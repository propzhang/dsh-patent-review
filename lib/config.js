/**
 * Persistent configuration + credentials for the patent-review plugin.
 *
 * Files live under <dataDir> (default ~/.dsh/patent-review):
 *   config.json       non-secret settings (safe to show)
 *   credentials.json  API keys/secrets (write-only from tools/UI; never echoed)
 *   runtime-state.json last connectivity of each source
 *
 * Credentials can also come from environment variables:
 *   EPO_OPS_KEY / EPO_OPS_CONSUMER_KEY, EPO_OPS_SECRET / EPO_OPS_CONSUMER_SECRET,
 *   USPTO_API_KEY, OPENALEX_KEY / OPENALEX_API_KEY.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { UserError, clampInt, ensureDir, isAllowedPythonPath, readJson, redactSecrets, writeJson } from './util.js'
import { PROXY_MODES, maskProxyUrl, normalizeProxyConfig, validateProxyUrl } from './proxy.js'

export const SOURCE_NAMES = ['webSearch', 'googlePatents', 'epoOps', 'uspto', 'openAlex', 'localCn']
export const SOURCE_LABELS = {
  webSearch: '官方 web_search',
  googlePatents: 'Google Patents',
  epoOps: 'EPO OPS',
  uspto: 'USPTO',
  openAlex: 'OpenAlex（NPL）',
  localCn: '本地 CN 库（占位）',
}
export const SEARCH_DEPTHS = ['fast', 'standard', 'deep']
export const PRIVACY_MODES = ['auto', 'strict', 'standard']
export const MULTI_AGENT_MODES = ['bySource']

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  sources: Object.freeze({
    webSearch: true,
    googlePatents: true,
    epoOps: false,
    uspto: false,
    openAlex: true,
    localCn: false,
  }),
  multiAgent: Object.freeze({ enabled: true, maxAgents: 4, mode: 'bySource' }),
  proxy: Object.freeze({ mode: 'auto', url: '', noProxy: '' }),
  searchDepth: 'standard',
  privacyMode: 'auto',
  concurrency: 3,
  timeoutMs: 20000,
  rateLimitMs: 1200,
  retryBaseMs: 600,
  maxCandidates: 30,
  detailTopN: 8,
  openAlexPerPage: 8,
  cacheTtlMs: 24 * 60 * 60 * 1000,
  reportDir: '',
  pythonPath: '',
})

export function resolveDshHome() {
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.trim()) return path.resolve(env.trim())
  return path.join(os.homedir(), '.dsh')
}

export function resolveDataDir(rawConfig = {}) {
  const fromConfig = typeof rawConfig?.dataDir === 'string' ? rawConfig.dataDir.trim() : ''
  const fromEnv = process.env.DSH_PATENT_REVIEW_DIR?.trim() || ''
  return path.resolve(fromConfig || fromEnv || path.join(resolveDshHome(), 'patent-review'))
}

function deepClone(v) {
  return JSON.parse(JSON.stringify(v))
}

export function defaults() {
  return deepClone(DEFAULT_CONFIG)
}

function asBool(value, name) {
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === 'on' || value === 1) return true
  if (value === 'false' || value === 'off' || value === 0) return false
  throw new UserError(`配置项 ${name} 必须是布尔值`)
}

function asEnum(value, allowed, name) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new UserError(`配置项 ${name} 取值必须是 ${allowed.join(' | ')} 之一`)
  }
  return value
}

function asString(value, name, max = 1000) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new UserError(`配置项 ${name} 必须是字符串`)
  if (value.length > max) throw new UserError(`配置项 ${name} 过长（上限 ${max} 字符）`)
  return value.trim()
}

export function createConfigStore({ dataDir, log = () => {} }) {
  ensureDir(dataDir)
  const configPath = path.join(dataDir, 'config.json')
  const credentialsPath = path.join(dataDir, 'credentials.json')
  const statePath = path.join(dataDir, 'runtime-state.json')

  function readConfigFile() {
    const raw = readJson(configPath, undefined)
    if (raw === undefined) return {}
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return raw
  }

  function getConfig() {
    const raw = readConfigFile()
    const cfg = defaults()
    if (raw.sources && typeof raw.sources === 'object') {
      for (const name of SOURCE_NAMES) {
        if (typeof raw.sources[name] === 'boolean') cfg.sources[name] = raw.sources[name]
      }
    }
    if (raw.multiAgent && typeof raw.multiAgent === 'object') {
      if (typeof raw.multiAgent.enabled === 'boolean') cfg.multiAgent.enabled = raw.multiAgent.enabled
      if (Number.isFinite(Number(raw.multiAgent.maxAgents))) cfg.multiAgent.maxAgents = clampInt(raw.multiAgent.maxAgents, 2, 4, 4)
      if (MULTI_AGENT_MODES.includes(raw.multiAgent.mode)) cfg.multiAgent.mode = raw.multiAgent.mode
    }
    // Older config.json files have no proxy block: defaults() already fills it.
    // Re-validate hand-edited values so a bad URL never reaches the transport.
    if (raw.proxy && typeof raw.proxy === 'object' && !Array.isArray(raw.proxy)) {
      const normalized = normalizeProxyConfig(raw.proxy)
      // Keep an invalid hand-edited URL verbatim so the transport fails closed
      // (PROXY_UNAVAILABLE) instead of silently going direct.
      const rawUrl = typeof raw.proxy.url === 'string' ? raw.proxy.url.trim().slice(0, 500) : ''
      const checked = validateProxyUrl(rawUrl)
      cfg.proxy = { mode: normalized.mode, url: checked.ok ? checked.url : rawUrl, noProxy: normalized.noProxy }
    }
    if (SEARCH_DEPTHS.includes(raw.searchDepth)) cfg.searchDepth = raw.searchDepth
    if (PRIVACY_MODES.includes(raw.privacyMode)) cfg.privacyMode = raw.privacyMode
    if (Number.isFinite(Number(raw.concurrency))) cfg.concurrency = clampInt(raw.concurrency, 1, 8, 3)
    if (Number.isFinite(Number(raw.timeoutMs))) cfg.timeoutMs = clampInt(raw.timeoutMs, 3000, 120000, 20000)
    if (Number.isFinite(Number(raw.rateLimitMs))) cfg.rateLimitMs = clampInt(raw.rateLimitMs, 0, 10000, 1200)
    if (Number.isFinite(Number(raw.retryBaseMs))) cfg.retryBaseMs = clampInt(raw.retryBaseMs, 0, 10000, 600)
    if (Number.isFinite(Number(raw.maxCandidates))) cfg.maxCandidates = clampInt(raw.maxCandidates, 5, 100, 30)
    if (Number.isFinite(Number(raw.detailTopN))) cfg.detailTopN = clampInt(raw.detailTopN, 0, 15, 8)
    if (Number.isFinite(Number(raw.openAlexPerPage))) cfg.openAlexPerPage = clampInt(raw.openAlexPerPage, 1, 25, 8)
    if (Number.isFinite(Number(raw.cacheTtlMs))) cfg.cacheTtlMs = clampInt(raw.cacheTtlMs, 0, 365 * 24 * 3600 * 1000, DEFAULT_CONFIG.cacheTtlMs)
    if (typeof raw.reportDir === 'string') cfg.reportDir = raw.reportDir
    // Re-validate on read too: a hand-edited config.json must not smuggle an
    // arbitrary executable into spawn(). Invalid values fall back to auto-detect.
    if (typeof raw.pythonPath === 'string') cfg.pythonPath = isAllowedPythonPath(raw.pythonPath) ? raw.pythonPath : ''
    return cfg
  }

  /** Validate + merge a user patch; returns the new full config. Throws UserError. */
  function applyPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new UserError('patch 必须是对象')
    const current = getConfig()
    const next = deepClone(current)
    for (const key of Object.keys(patch)) {
      const value = patch[key]
      if (key === 'sources') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserError('sources 必须是对象')
        for (const [name, v] of Object.entries(value)) {
          if (!SOURCE_NAMES.includes(name)) throw new UserError(`未知搜索源：${name}`)
          next.sources[name] = asBool(v, `sources.${name}`)
        }
      } else if (key === 'multiAgent') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserError('multiAgent 必须是对象')
        for (const [k, v] of Object.entries(value)) {
          if (k === 'enabled') next.multiAgent.enabled = asBool(v, 'multiAgent.enabled')
          else if (k === 'maxAgents') {
            const n = Number(v)
            if (!Number.isInteger(n) || n < 2 || n > 4) throw new UserError('multiAgent.maxAgents 必须是 2–4 的整数')
            next.multiAgent.maxAgents = n
          } else if (k === 'mode') next.multiAgent.mode = asEnum(v, MULTI_AGENT_MODES, 'multiAgent.mode')
          else throw new UserError(`未知配置项：multiAgent.${k}`)
        }
      } else if (key === 'proxy') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserError('proxy 必须是对象')
        for (const [k, v] of Object.entries(value)) {
          if (k === 'mode') next.proxy.mode = asEnum(v, PROXY_MODES, 'proxy.mode')
          else if (k === 'url') {
            const raw = asString(v, 'proxy.url', 500)
            const checked = validateProxyUrl(raw)
            if (!checked.ok) throw new UserError(`配置项 proxy.url ${checked.error}`)
            next.proxy.url = checked.url
          } else if (k === 'noProxy') next.proxy.noProxy = asString(v, 'proxy.noProxy', 500)
          else throw new UserError(`未知配置项：proxy.${k}`)
        }
      } else if (key === 'searchDepth') next.searchDepth = asEnum(value, SEARCH_DEPTHS, 'searchDepth')
      else if (key === 'privacyMode') next.privacyMode = asEnum(value, PRIVACY_MODES, 'privacyMode')
      else if (key === 'concurrency') next.concurrency = rangeInt(value, 1, 8, 'concurrency')
      else if (key === 'timeoutMs') next.timeoutMs = rangeInt(value, 3000, 120000, 'timeoutMs')
      else if (key === 'rateLimitMs') next.rateLimitMs = rangeInt(value, 0, 10000, 'rateLimitMs')
      else if (key === 'retryBaseMs') next.retryBaseMs = rangeInt(value, 0, 10000, 'retryBaseMs')
      else if (key === 'maxCandidates') next.maxCandidates = rangeInt(value, 5, 100, 'maxCandidates')
      else if (key === 'detailTopN') next.detailTopN = rangeInt(value, 0, 15, 'detailTopN')
      else if (key === 'openAlexPerPage') next.openAlexPerPage = rangeInt(value, 1, 25, 'openAlexPerPage')
      else if (key === 'cacheTtlMs') next.cacheTtlMs = rangeInt(value, 0, 365 * 24 * 3600 * 1000, 'cacheTtlMs')
      else if (key === 'reportDir') next.reportDir = asString(value, 'reportDir', 500)
      else if (key === 'pythonPath') {
        const p = asString(value, 'pythonPath', 500)
        if (p && !isAllowedPythonPath(p)) {
          throw new UserError('pythonPath 必须是已存在的 Python 解释器绝对路径（如 C:\\...\\python.exe），不允许指向其它程序')
        }
        next.pythonPath = p
      }
      else if (key === 'version') { /* ignore */ }
      else throw new UserError(`未知配置项：${key}`)
    }
    writeJson(configPath, next)
    log('info', `config saved (${Object.keys(patch).join(', ') || 'noop'})`)
    return next
  }

  function rangeInt(value, min, max, name) {
    const n = Number(value)
    if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`配置项 ${name} 必须是 ${min}–${max} 的整数`)
    return n
  }

  function resetConfig() {
    writeJson(configPath, defaults())
    return getConfig()
  }

  function readCredentialFile() {
    const raw = readJson(credentialsPath, {})
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return raw
  }

  function writeCredentialFile(obj) {
    ensureDir(dataDir)
    fs.writeFileSync(credentialsPath, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(credentialsPath, 0o600)
    } catch {}
  }

  /** Effective credentials (file overrides env when both present). Never return to callers/logs. */
  function getCredentials() {
    const file = readCredentialFile()
    const env = process.env
    const pick = (...vals) => vals.map((v) => (typeof v === 'string' ? v.trim() : '')).find(Boolean) || ''
    const epoKey = pick(file?.epoOps?.consumerKey, env.EPO_OPS_KEY, env.EPO_OPS_CONSUMER_KEY)
    const epoSecret = pick(file?.epoOps?.consumerSecret, env.EPO_OPS_SECRET, env.EPO_OPS_CONSUMER_SECRET)
    const usptoKey = pick(file?.uspto?.apiKey, env.USPTO_API_KEY, env.USPTO_KEY)
    const openAlexKey = pick(file?.openAlex?.apiKey, env.OPENALEX_KEY, env.OPENALEX_API_KEY)
    const proxyUser = pick(file?.proxy?.username)
    const proxyPass = pick(file?.proxy?.password)
    return {
      epoOps: { consumerKey: epoKey, consumerSecret: epoSecret, configured: Boolean(epoKey && epoSecret) },
      uspto: { apiKey: usptoKey, configured: Boolean(usptoKey) },
      openAlex: { apiKey: openAlexKey, configured: true, hasKey: Boolean(openAlexKey) },
      proxy: { username: proxyUser, password: proxyPass, configured: Boolean(proxyUser || proxyPass), hasAuth: Boolean(proxyUser || proxyPass) },
    }
  }

  /** Patch credentials. Only known keys accepted; empty string leaves existing value untouched. */
  function applyCredentialPatch(patch) {
    if (patch === undefined || patch === null) return
    if (typeof patch !== 'object' || Array.isArray(patch)) throw new UserError('credentials 必须是对象')
    const file = readCredentialFile()
    const allowed = { epoOps: ['consumerKey', 'consumerSecret'], uspto: ['apiKey'], openAlex: ['apiKey'], proxy: ['username', 'password'] }
    for (const [group, fields] of Object.entries(patch)) {
      if (!allowed[group]) throw new UserError(`未知凭据分组：${group}`)
      if (fields === null || fields === undefined) continue
      if (typeof fields !== 'object' || Array.isArray(fields)) throw new UserError(`credentials.${group} 必须是对象`)
      for (const [field, raw] of Object.entries(fields)) {
        if (!allowed[group].includes(field)) throw new UserError(`未知凭据项：credentials.${group}.${field}`)
        if (raw === undefined || raw === null) continue
        if (typeof raw !== 'string') throw new UserError(`credentials.${group}.${field} 必须是字符串`)
        const value = raw.trim()
        if (!value) continue
        if (value.length > 2000) throw new UserError(`credentials.${group}.${field} 过长`)
        file[group] = { ...(file[group] || {}), [field]: value }
      }
    }
    writeCredentialFile(file)
    log('info', 'credentials updated (values not logged)')
  }

  function clearCredentials(groups) {
    if (!Array.isArray(groups) || groups.length === 0) return
    const file = readCredentialFile()
    for (const group of groups) {
      if (!['epoOps', 'uspto', 'openAlex', 'proxy'].includes(group)) throw new UserError(`未知凭据分组：${group}`)
      delete file[group]
    }
    writeCredentialFile(file)
    log('info', 'credentials cleared')
  }

  /** Safe, non-secret snapshot for tools and the settings page. */
  function getPublicConfig() {
    const cfg = getConfig()
    const creds = getCredentials()
    const fileCreds = readCredentialFile()
    const sourceInfo = {}
    for (const name of SOURCE_NAMES) {
      let configured = true
      let note = ''
      if (name === 'epoOps') {
        configured = creds.epoOps.configured
        note = configured ? '已配置 key' : '未配置 key（需 EPO_OPS_KEY / EPO_OPS_SECRET 或设置页凭据）'
      } else if (name === 'uspto') {
        configured = creds.uspto.configured
        note = configured ? '已配置 key' : '未配置 key（需 USPTO_API_KEY 或设置页凭据）'
      } else if (name === 'openAlex') {
        configured = true
        note = creds.openAlex.hasKey ? '免 key 可用；已配置可选 key' : '免 key 可用（共享日额度）'
      } else if (name === 'localCn') {
        configured = false
        note = '占位：本地 CN 全量库未接入（待 ipdps 数据）'
      } else if (name === 'webSearch') {
        configured = true
        note = '使用 DSH 官方 web.search；若当前 profile 无可用 provider 则返回 not_configured'
      } else if (name === 'googlePatents') {
        configured = true
        note = '免 key；非官方网页接口，低频/限速/缓存使用'
      }
      sourceInfo[name] = { enabled: cfg.sources[name], configured, note }
    }
    const state = readJson(statePath, { sources: {}, lastRun: null })
    const safeSources = {}
    for (const [name, info] of Object.entries(state?.sources || {})) {
      safeSources[name] = { ...info, note: redactSecrets(String(info?.note || '')) }
    }
    const publicCfg = { ...cfg, proxy: { mode: cfg.proxy.mode, url: maskProxyUrl(cfg.proxy.url), noProxy: cfg.proxy.noProxy } }
    return {
      config: publicCfg,
      proxy: {
        mode: cfg.proxy.mode,
        url: maskProxyUrl(cfg.proxy.url),
        noProxy: cfg.proxy.noProxy,
        hasAuth: creds.proxy.configured,
        resolved: null,
      },
      sources: sourceInfo,
      enabledSources: SOURCE_NAMES.filter((n) => cfg.sources[n]),
      credentials: {
        epoOps: { configured: creds.epoOps.configured, fromFile: Boolean(fileCreds?.epoOps?.consumerKey || fileCreds?.epoOps?.consumerSecret) },
        uspto: { configured: creds.uspto.configured, fromFile: Boolean(fileCreds?.uspto?.apiKey) },
        openAlex: { configured: true, hasKey: creds.openAlex.hasKey, fromFile: Boolean(fileCreds?.openAlex?.apiKey) },
        proxy: { configured: creds.proxy.configured, hasAuth: creds.proxy.configured, fromFile: Boolean(fileCreds?.proxy?.username || fileCreds?.proxy?.password) },
      },
      sourceHealth: safeSources,
      lastRun: state?.lastRun || null,
      paths: { dataDir, configPath, reportsDir: resolveReportsDir(cfg), credentialsConfigured: fs.existsSync(credentialsPath) },
      disclaimer: '凭据只写不回显；任何输出、报告、日志都不包含密钥值。',
    }
  }

  function resolveReportsDir(cfg = getConfig()) {
    return path.resolve(cfg.reportDir || path.join(dataDir, 'reports'))
  }

  function recordSourceHealth(entries) {
    try {
      const state = readJson(statePath, { sources: {}, lastRun: null })
      const sources = { ...(state?.sources || {}) }
      const at = new Date().toISOString()
      for (const [name, info] of Object.entries(entries || {})) {
        sources[name] = { status: info.status, at, hits: info.hits ?? 0, durationMs: info.durationMs ?? null, note: redactSecrets(String(info.note || '')).slice(0, 400) }
      }
      writeJson(statePath, { ...state, sources })
    } catch {}
  }

  function recordLastRun(run) {
    try {
      const state = readJson(statePath, { sources: {} })
      writeJson(statePath, { ...state, lastRun: run })
    } catch {}
  }

  return {
    dataDir,
    configPath,
    credentialsPath,
    statePath,
    getConfig,
    getPublicConfig,
    applyPatch,
    resetConfig,
    getCredentials,
    applyCredentialPatch,
    clearCredentials,
    resolveReportsDir,
    recordSourceHealth,
    recordLastRun,
  }
}

export { writeJson }
