/**
 * Outbound HTTP transport with optional HTTP(S) proxy support.
 *
 * Design:
 *  - An explicitly injected `fetchImpl` always wins: no proxy is layered on top,
 *    no environment/registry lookup happens.
 *  - Production (no injected fetch) resolves the route lazily at real request
 *    time and caches the system-proxy lookup for 45s. `proxy.mode`:
 *      auto   env HTTPS_PROXY/HTTP_PROXY/ALL_PROXY -> Windows registry -> direct
 *      manual config.proxy.url (http/https only, no embedded userinfo)
 *      off    always globalThis.fetch
 *  - localhost / 127.0.0.0/8 / ::1 always bypass the proxy.
 *  - When a proxy is required we lazily load undici once and allocate one
 *    ProxyAgent; requests use undici's own fetch with a per-request
 *    `dispatcher`. `setGlobalDispatcher` is never called, so the host's
 *    start-up dispatcher behaviour for direct requests is preserved.
 *  - If a proxy is required but undici is unavailable (or SOCKS/PAC is
 *    configured), we fail closed with PROXY_UNAVAILABLE instead of silently
 *    going direct.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { redactSecrets, truncate } from './util.js'

export const PROXY_MODES = ['auto', 'manual', 'off']
export const DEFAULT_PROXY = Object.freeze({ mode: 'auto', url: '', noProxy: '' })
export const WIN_INET_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const DEFAULT_RESOLVE_TTL_MS = 45000
const REG_TIMEOUT_MS = 3000

const PROXY_UNAVAILABLE_HINT =
  '代理已启用但当前环境不可用（无法加载 undici / 不支持的 SOCKS 或 PAC），已拒绝直连；请在设置→网络代理改用手动 http 代理或关闭代理。'

function proxyError(code, message, hint) {
  return { code: code || 'PROXY_UNAVAILABLE', message, hint: hint || PROXY_UNAVAILABLE_HINT }
}

function sanitizeRouteError(err) {
  if (!err) return null
  return {
    code: err.code || 'PROXY_UNAVAILABLE',
    message: redactSecrets(truncate(String(err.message || '代理不可用'), 300)),
    hint: redactSecrets(truncate(String(err.hint || PROXY_UNAVAILABLE_HINT), 300)),
  }
}

function stripBrackets(host) {
  const h = String(host || '').trim()
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h
}

/**
 * Validate/normalize a manually configured proxy URL.
 * Only http:// and https:// are accepted; SOCKS and embedded userinfo are rejected.
 */
export function validateProxyUrl(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return { ok: true, url: '' }
  let u
  try {
    u = new URL(raw)
  } catch {
    return { ok: false, error: '不是合法的代理 URL（示例：http://127.0.0.1:10808）' }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `仅支持 http:// 或 https:// 代理（不支持 ${u.protocol.replace(':', '')} / SOCKS）` }
  }
  if (!u.hostname) return { ok: false, error: '代理 URL 缺少主机名' }
  if (u.username || u.password || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(raw)) {
    return { ok: false, error: '代理 URL 不允许内嵌用户名/密码，请改用代理用户名/密码凭据（只写不回显）' }
  }
  if (u.hash) return { ok: false, error: '代理 URL 不支持 # 片段' }
  const pathPart = u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : ''
  return { ok: true, url: `${u.protocol}//${u.host}${pathPart}${u.search}` }
}

/** Strip userinfo/path/query: only scheme://host:port is ever shown or logged. */
export function maskProxyUrl(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return `${u.protocol}//${u.host}`
  } catch {
    return ''
  }
}

export function normalizeProxyConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const mode = PROXY_MODES.includes(src.mode) ? src.mode : 'auto'
  const checked = validateProxyUrl(src.url)
  const noProxy = typeof src.noProxy === 'string' ? src.noProxy.trim().slice(0, 500) : ''
  return {
    mode,
    url: checked.ok ? checked.url : '',
    invalidUrlError: checked.ok ? '' : checked.error,
    noProxy,
  }
}

/** Always-bypassed hosts: localhost, 127.0.0.0/8, ::1. */
export function isAlwaysBypassed(hostname) {
  const h = stripBrackets(String(hostname || '').trim().toLowerCase())
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || /^0*:0*:0*:0*:0*:0*:0*:0*1$/.test(h)) return true
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) return true
  return false
}

function matchesNoProxyEntry(entry, host, port) {
  let e = String(entry || '').trim().toLowerCase()
  if (!e) return false
  if (e === '<local>') return !host.includes('.') && !host.includes(':')
  if (e === '*') return true
  // Split optional :port (IPv6 literals use [..]).
  let entryHost = e
  let entryPort = ''
  const m = e.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/)
  if (m) {
    entryHost = m[1]
    entryPort = m[2]
  }
  if (entryPort && String(port) !== entryPort) return false
  entryHost = stripBrackets(entryHost)
  if (entryHost.startsWith('.')) entryHost = entryHost.slice(1)
  if (!entryHost) return false
  if (entryHost === '*') return true
  if (entryHost.includes('*') || entryHost.includes('?')) {
    const pattern =
      '^' +
      entryHost
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$'
    return new RegExp(pattern, 'i').test(host)
  }
  return host === entryHost || host.endsWith('.' + entryHost)
}

/** True when targetUrl must bypass any proxy (always-bypass hosts + noProxy list). */
export function shouldBypassProxy(targetUrl, noProxy = '') {
  let u
  try {
    u = new URL(String(targetUrl))
  } catch {
    return false
  }
  const host = stripBrackets(u.hostname.toLowerCase())
  if (isAlwaysBypassed(host)) return true
  const port = u.port || (u.protocol === 'https:' ? '443' : '80')
  const entries = String(noProxy ?? '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  for (const entry of entries) {
    if (matchesNoProxyEntry(entry, host, port)) return true
  }
  return false
}

function envValue(env, name) {
  if (!env || typeof env !== 'object') return ''
  const target = String(name).toUpperCase()
  let found = ''
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== target) continue
    const v = env[key]
    if (typeof v === 'string' && v.trim()) found = v.trim()
  }
  return found
}

/** Pick the first non-empty proxy env var: HTTPS_PROXY/HTTP_PROXY/ALL_PROXY (case-insensitive). */
export function envProxyInfo(env = process.env) {
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
    const raw = envValue(env, name)
    if (!raw) continue
    const checked = validateProxyUrl(raw)
    if (!checked.ok) {
      return {
        found: true,
        source: `env:${name}`,
        raw,
        proxyUrl: '',
        error: proxyError('PROXY_UNAVAILABLE', `环境变量 ${name} 的代理地址不受支持：${checked.error}`),
      }
    }
    return { found: true, source: `env:${name}`, raw, proxyUrl: checked.url }
  }
  return { found: false }
}

export function envNoProxy(env = process.env) {
  return envValue(env, 'NO_PROXY') || envValue(env, 'NOPROXY')
}

/** Parse `reg query HKCU\...\Internet Settings` stdout into a value map. */
export function parseRegQueryOutput(text) {
  const out = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s+(\S+)\s+(REG_\w+)(?:\s+(.*))?$/)
    if (!m) continue
    const name = m[1]
    const value = (m[3] ?? '').trim()
    if (name === 'ProxyEnable') {
      out.ProxyEnable = /^0x[0-9a-f]+$/i.test(value) ? parseInt(value, 16) : Number(value)
    } else {
      out[name] = value
    }
  }
  return out
}

/** Normalize raw registry values (accepts both raw reg names and normalized field names). */
export function parseWindowsProxyInfo(reg) {
  if (!reg || typeof reg !== 'object') return null
  const enableRaw = reg.ProxyEnable ?? reg.proxyEnable ?? reg.enabled
  let enabled = false
  if (typeof enableRaw === 'number') enabled = enableRaw !== 0
  else if (typeof enableRaw === 'boolean') enabled = enableRaw
  else if (enableRaw !== undefined && enableRaw !== null) {
    const s = String(enableRaw).trim().toLowerCase()
    enabled = s === '1' || s === '0x1' || s === 'true' || s === 'on'
  }
  const serverRaw = reg.ProxyServer ?? reg.proxyServer ?? ''
  const overrideRaw = reg.ProxyOverride ?? reg.proxyOverride ?? ''
  const pacRaw = reg.AutoConfigURL ?? reg.autoConfigURL ?? reg.pac ?? ''
  const proxyServer = typeof serverRaw === 'string' ? serverRaw.trim() : ''
  const proxyOverride = typeof overrideRaw === 'string' ? overrideRaw.trim() : ''
  const pac = typeof pacRaw === 'string' ? pacRaw.trim() : ''
  return { proxyEnable: enabled && Boolean(proxyServer), proxyServer, proxyOverride, pac }
}

/**
 * Resolve the Windows ProxyServer value for a target protocol.
 * Supports `host:port` (all protocols) and `http=host:port;https=host:port`.
 * SOCKS entries are rejected (fail closed).
 */
export function parseProxyServerFor(proxyServer, targetProtocol = 'https:') {
  const raw = String(proxyServer ?? '').trim()
  if (!raw) return { ok: true, url: '' }
  const scheme = String(targetProtocol || 'https:').replace(/:$/, '').toLowerCase()
  if (!raw.includes('=')) {
    return normalizeRegistryProxyValue(raw, 'all')
  }
  const entries = {}
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (key && val) entries[key] = val
  }
  const keys = Object.keys(entries)
  if (!keys.length) return normalizeRegistryProxyValue(raw, 'all')
  let pickedKey = ''
  let picked = ''
  if (entries[scheme]) {
    pickedKey = scheme
    picked = entries[scheme]
  } else if (scheme === 'https' && entries.http) {
    // Windows commonly applies the HTTP proxy to HTTPS via CONNECT when only http= is listed.
    pickedKey = 'http'
    picked = entries.http
  } else if (scheme === 'http' && entries.https) {
    pickedKey = 'https'
    picked = entries.https
  } else if (entries.all) {
    pickedKey = 'all'
    picked = entries.all
  } else if (entries.socks) {
    return { ok: false, error: proxyError('PROXY_UNAVAILABLE', '系统代理为 SOCKS，不受支持；请在设置→网络代理改用手动 http 代理或关闭代理。') }
  } else {
    return { ok: true, url: '' }
  }
  return normalizeRegistryProxyValue(picked, pickedKey)
}

function normalizeRegistryProxyValue(value, key) {
  let raw = String(value || '').trim()
  if (!raw) return { ok: true, url: '' }
  if (/^socks/i.test(raw)) {
    return { ok: false, error: proxyError('PROXY_UNAVAILABLE', `系统代理项 ${key}=${raw} 为 SOCKS，不受支持；请在设置→网络代理改用手动 http 代理或关闭代理。`) }
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`
  const checked = validateProxyUrl(raw)
  if (!checked.ok) {
    return { ok: false, error: proxyError('PROXY_UNAVAILABLE', `系统代理地址 ${maskProxyUrl(raw) || '[无效]'} 无效：${checked.error}`) }
  }
  return { ok: true, url: checked.url }
}

/**
 * Read Windows per-user Internet Settings via hidden reg.exe with timeout.
 * Failures degrade to null (caller falls back to direct) and never throw.
 */
export function readWindowsProxyRegistry({ execFileImpl = execFile, timeoutMs = REG_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    try {
      const fn = typeof execFileImpl === 'function' ? execFileImpl : execFile
      fn(
        'reg',
        ['query', WIN_INET_KEY],
        { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8' },
        (error, stdout) => {
          if (error) {
            resolve(null)
            return
          }
          try {
            resolve(parseRegQueryOutput(stdout))
          } catch {
            resolve(null)
          }
        },
      )
    } catch {
      resolve(null)
    }
  })
}

/** Default undici loader: package resolution first, then Electron app.asar fallback. */
export async function defaultLoadUndici() {
  const usable = (mod) => (mod && typeof mod.fetch === 'function' && typeof mod.ProxyAgent === 'function' ? mod : null)
  try {
    const mod = usable(await import('undici'))
    if (mod) return mod
  } catch {}
  try {
    const req = createRequire(import.meta.url)
    const mod = usable(req('undici'))
    if (mod) return mod
  } catch {}
  // Dev/worktree or linked install: reuse the profile's existing undici package.
  try {
    const dshHome = (process.env.DSH_HOME && process.env.DSH_HOME.trim()) || path.join(os.homedir(), '.dsh')
    const profilesDir = path.join(dshHome, 'profiles')
    for (const name of fs.readdirSync(profilesDir)) {
      const file = path.join(profilesDir, name, 'node_modules', 'undici', 'index.js')
      if (!fs.existsSync(file)) continue
      const mod = usable(await import(pathToFileURL(file).href))
      if (mod) return mod
    }
  } catch {}
  try {
    const exeDir = path.dirname(process.execPath || '')
    if (exeDir) {
      const file = path.join(exeDir, 'resources', 'app.asar', 'dsh', 'node_modules', 'undici', 'index.js')
      const mod = usable(await import(pathToFileURL(file).href))
      if (mod) return mod
    }
  } catch {}
  return null
}

function proxyAuthToken(creds) {
  const p = creds?.proxy
  if (!p || typeof p !== 'object') return ''
  const username = typeof p.username === 'string' ? p.username : ''
  const password = typeof p.password === 'string' ? p.password : ''
  if (!username && !password) return ''
  return 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
}

function publicRoute(route) {
  const base = { via: route.via, proxyHost: route.proxyHost || '', source: route.source || '' }
  if (route.bypassed) base.bypassed = true
  if (route.error) {
    base.errorCode = route.error.code
    base.error = route.error
  }
  return base
}

export function createHttpTransport({
  config,
  fetchImpl,
  env = process.env,
  readSystemProxy,
  loadUndici,
  getCredentials,
  log = () => {},
  resolveTtlMs = DEFAULT_RESOLVE_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const injected = typeof fetchImpl === 'function'
  const proxyCfg = normalizeProxyConfig(config && typeof config === 'object' && config.proxy ? config.proxy : config)
  let resolvedCache = null
  let resolvePromise = null
  let undiciModule = null
  let undiciPromise = null
  let agentState = null
  let lastRoute = null

  function currentToken() {
    let creds = null
    try {
      creds = typeof getCredentials === 'function' ? getCredentials() : config?.credentials
    } catch {
      creds = null
    }
    return proxyAuthToken(creds)
  }

  async function systemInfo() {
    const t = now()
    if (resolvedCache && resolveTtlMs > 0 && t - resolvedCache.at < resolveTtlMs) return resolvedCache.info
    if (resolvePromise) return resolvePromise
    resolvePromise = (async () => {
      let info
      const envInfo = envProxyInfo(env)
      if (envInfo.found) {
        const noProxy = [proxyCfg.noProxy, envNoProxy(env)].filter(Boolean).join(',')
        if (envInfo.error) {
          info = { kind: 'env', source: envInfo.source, error: sanitizeRouteError(envInfo.error), noProxy }
        } else {
          info = { kind: 'env', source: envInfo.source, proxyUrl: envInfo.proxyUrl, noProxy }
        }
      } else {
        let rawReg = null
        try {
          if (typeof readSystemProxy === 'function') rawReg = await readSystemProxy()
          else if (process.platform === 'win32') rawReg = await readWindowsProxyRegistry()
        } catch {
          rawReg = null
        }
        const parsed = parseWindowsProxyInfo(rawReg)
        if (parsed && (parsed.proxyEnable || parsed.pac)) {
          const noProxy = [proxyCfg.noProxy, parsed.proxyOverride, envNoProxy(env)].filter(Boolean).join(',')
          info = { kind: 'registry', source: 'registry', reg: parsed, noProxy }
        } else {
          info = { kind: 'direct', source: 'direct', noProxy: [proxyCfg.noProxy, envNoProxy(env)].filter(Boolean).join(',') }
        }
      }
      resolvedCache = { at: now(), info }
      return info
    })().finally(() => {
      resolvePromise = null
    })
    return resolvePromise
  }

  function routeFromProxyUrl(proxyUrl, source) {
    let u
    try {
      u = new URL(proxyUrl)
    } catch {
      return { via: 'proxy', source, error: sanitizeRouteError(proxyError('PROXY_UNAVAILABLE', '代理地址无效，已拒绝直连。')) }
    }
    return {
      via: 'proxy',
      source,
      proxyUrl,
      proxyHost: u.host,
      proxy: { protocol: u.protocol, host: u.hostname, port: u.port || (u.protocol === 'https:' ? '443' : '80') },
    }
  }

  async function resolveRoute(url) {
    if (injected) return { via: 'direct', source: 'injected' }
    let protocol = 'https:'
    try {
      protocol = new URL(String(url)).protocol
    } catch {}
    if (proxyCfg.mode === 'off') return { via: 'direct', source: 'off' }
    // Always-bypassed hosts and configured noProxy entries skip any lookup.
    if (shouldBypassProxy(url, proxyCfg.noProxy)) return { via: 'direct', source: proxyCfg.mode, bypassed: true }
    if (proxyCfg.mode === 'manual') {
      if (proxyCfg.invalidUrlError) {
        return { via: 'proxy', source: 'manual', error: sanitizeRouteError(proxyError('PROXY_UNAVAILABLE', `代理地址无效：${proxyCfg.invalidUrlError}，已拒绝直连。`)) }
      }
      if (!proxyCfg.url) return { via: 'direct', source: 'manual-empty' }
      return routeFromProxyUrl(proxyCfg.url, 'manual')
    }
    // auto
    const info = await systemInfo()
    if (shouldBypassProxy(url, info.noProxy || '')) return { via: 'direct', source: info.source, bypassed: true }
    if (info.error) return { via: 'proxy', source: info.source, error: sanitizeRouteError(info.error) }
    if (info.kind === 'env') return routeFromProxyUrl(info.proxyUrl, info.source)
    if (info.kind === 'registry') {
      const reg = info.reg
      if (reg.proxyEnable && reg.proxyServer) {
        const picked = parseProxyServerFor(reg.proxyServer, protocol)
        if (!picked.ok) return { via: 'proxy', source: 'registry', error: sanitizeRouteError(picked.error) }
        if (!picked.url) return { via: 'direct', source: 'registry' }
        return routeFromProxyUrl(picked.url, 'registry')
      }
      if (reg.pac) {
        return {
          via: 'proxy',
          source: 'registry:pac',
          error: sanitizeRouteError(
            proxyError(
              'PROXY_UNAVAILABLE',
              '检测到 Windows 自动配置脚本（PAC / AutoConfigURL）不受支持，已拒绝直连；请在设置→网络代理改用手动 http 代理或关闭代理。',
            ),
          ),
        }
      }
    }
    return { via: 'direct', source: info.source || 'direct' }
  }

  function recordRoute(route, meta) {
    lastRoute = {
      via: route.via,
      proxyHost: route.proxyHost || '',
      source: route.source || '',
      ...(route.bypassed ? { bypassed: true } : {}),
      error: route.error || null,
      at: new Date(now()).toISOString(),
    }
    try {
      meta?.onRoute?.(publicRoute(route))
    } catch {}
  }

  async function ensureUndici() {
    if (undiciModule) return undiciModule
    if (!undiciPromise) {
      undiciPromise = (async () => {
        try {
          const loader = typeof loadUndici === 'function' ? loadUndici : defaultLoadUndici
          const mod = await loader()
          if (mod && typeof mod.fetch === 'function' && typeof mod.ProxyAgent === 'function') {
            undiciModule = mod
            return mod
          }
        } catch (error) {
          try {
            log('warn', `undici load failed: ${redactSecrets(String(error?.message || error))}`)
          } catch {}
        }
        return null
      })().finally(() => {
        undiciPromise = null
      })
    }
    return undiciPromise
  }

  async function ensureAgent(route, mod) {
    const token = currentToken()
    const key = `${route.proxyUrl}|${token}`
    if (agentState && agentState.key === key) return agentState.agent
    if (agentState) {
      const old = agentState.agent
      agentState = null
      Promise.resolve()
        .then(() => old?.close?.())
        .catch(() => {})
    }
    const options = { uri: route.proxyUrl }
    if (token) options.token = token
    const agent = new mod.ProxyAgent(options)
    agentState = { key, agent }
    return agent
  }

  function failClosed(message, hint) {
    const err = new Error(message)
    err.code = 'PROXY_UNAVAILABLE'
    err.hint = hint || PROXY_UNAVAILABLE_HINT
    err.proxyUnavailable = true
    return err
  }

  async function transportFetch(url, init = {}, meta = {}) {
    if (injected) {
      const route = { via: 'direct', source: 'injected' }
      recordRoute(route, meta)
      return fetchImpl(url, init)
    }
    const route = await resolveRoute(url)
    recordRoute(route, meta)
    if (route.error) {
      throw failClosed(`代理不可用：${route.error.message}`, route.error.hint)
    }
    if (route.via === 'direct') {
      const f = globalThis.fetch
      if (typeof f !== 'function') throw new Error('当前环境没有可用的 fetch 实现')
      return f(url, init)
    }
    const mod = await ensureUndici()
    if (!mod) {
      throw failClosed(
        '代理已启用但无法加载 undici，已拒绝直连（PROXY_UNAVAILABLE）；请检查插件安装，或在设置→网络代理改用手动 http 代理/关闭代理。',
      )
    }
    const agent = await ensureAgent(route, mod)
    return mod.fetch(url, { ...init, dispatcher: agent })
  }

  async function publicResolve(url) {
    if (injected) {
      const route = { via: 'direct', source: 'injected' }
      recordRoute(route)
      return publicRoute(route)
    }
    const route = await resolveRoute(url)
    recordRoute(route)
    return publicRoute(route)
  }

  function describe() {
    const base = {
      mode: proxyCfg.mode,
      url: maskProxyUrl(proxyCfg.url),
      noProxy: proxyCfg.noProxy,
      injected,
      via: 'unresolved',
      proxyHost: '',
      source: '',
      error: null,
      resolvedAt: null,
    }
    if (injected) return { ...base, via: 'direct', source: 'injected' }
    if (proxyCfg.mode === 'off') return { ...base, via: 'direct', source: 'off' }
    if (proxyCfg.mode === 'manual') {
      if (proxyCfg.invalidUrlError) {
        return {
          ...base,
          via: 'proxy',
          source: 'manual',
          error: sanitizeRouteError(proxyError('PROXY_UNAVAILABLE', `代理地址无效：${proxyCfg.invalidUrlError}`)),
        }
      }
      if (!proxyCfg.url) return { ...base, via: 'direct', source: 'manual-empty' }
      const route = routeFromProxyUrl(proxyCfg.url, 'manual')
      return { ...base, via: route.via, proxyHost: route.proxyHost || '', source: 'manual' }
    }
    if (lastRoute) {
      return {
        ...base,
        via: lastRoute.via,
        proxyHost: lastRoute.proxyHost || '',
        source: lastRoute.source || '',
        error: lastRoute.error || null,
        resolvedAt: lastRoute.at || null,
      }
    }
    return base
  }

  async function close() {
    const st = agentState
    agentState = null
    resolvedCache = null
    if (st?.agent) {
      try {
        await st.agent.close?.()
      } catch {
        try {
          await st.agent.destroy?.()
        } catch {}
      }
    }
  }

  const transport = {
    fetch: transportFetch,
    describe,
    resolve: publicResolve,
    close,
    dispose: close,
  }
  transportFetch.__transport = transport
  return transport
}
