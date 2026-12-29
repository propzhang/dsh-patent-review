// Offline proxy/P0 network diagnostics tests (zero real network; injected env/registry/undici).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  createHttpTransport,
  validateProxyUrl,
  maskProxyUrl,
  envProxyInfo,
  envNoProxy,
  shouldBypassProxy,
  isAlwaysBypassed,
  parseRegQueryOutput,
  parseWindowsProxyInfo,
  parseProxyServerFor,
} from '../lib/proxy.js'
import { fetchText, networkCode, networkHint, isNonRetryableNetworkCode } from '../lib/http.js'
import { createService } from '../lib/service.js'
import { createConfigStore } from '../lib/config.js'
import { createConnectionBridge } from '../lib/bridge.js'
import { createPatentCommand } from '../lib/commands.js'
import { formatConfigText, formatStatusText, formatProxyTestText } from '../lib/format.js'
import { redactSecrets } from '../lib/util.js'
import { startMock, tempDir, fixture } from './helpers/mock.mjs'

const GP_JSON = fixture('gp-xhr.json')
const SOURCES_OFF = { webSearch: false, googlePatents: false, epoOps: false, uspto: false, openAlex: false, localCn: false }

function resp(status, body = '', headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    text: async () => String(body),
  }
}

function makeFakeUndici(initialFetch) {
  let impl = initialFetch
  const log = { agents: [], fetches: [], closed: [], failedAgents: [] }
  class ProxyAgent {
    constructor(opts) {
      this.opts = opts
      this.closed = false
      log.agents.push(opts)
    }
    async close() {
      this.closed = true
      log.closed.push(this)
    }
    async destroy() {
      this.closed = true
    }
  }
  async function fetch(url, init) {
    log.fetches.push({ url: String(url), init, dispatcher: init?.dispatcher })
    if (typeof impl === 'function') return impl(url, init, log)
    return resp(200, '{}')
  }
  return {
    mod: { ProxyAgent, fetch, log },
    log,
    setFetch(fn) {
      impl = fn
    },
  }
}

async function withGlobalFetch(impl, fn) {
  const orig = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    if (typeof impl === 'function') return impl(url, init)
    return resp(200, 'DIRECT')
  }
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = orig
  }
}

function createProxyService({
  proxy,
  env = {},
  readSystemProxy = async () => null,
  loadUndici,
  endpoints = { openAlex: { base: 'http://openalex.invalid' } },
  dataDir,
  patch = {},
}) {
  const dir = dataDir || tempDir('dsh-pr-proxy-')
  const service = createService({
    dataDir: dir,
    endpoints,
    log: () => {},
    transportOptions: { env, readSystemProxy, loadUndici },
  })
  service.configStore.applyPatch({
    sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: false, localCn: false },
    retryBaseMs: 5,
    timeoutMs: 3000,
    ...(proxy ? { proxy } : {}),
    ...patch,
  })
  // rateLimitMs is clamped to >= 600 by config validation; Google tests below override to 1000ms as needed.
  if (patch?.rateLimitMs === 0) service.configStore.applyPatch({ rateLimitMs: 600 })
  return { service, dataDir: dir }
}

/** Service wired to a local mock server (injected fetchImpl = direct, no proxy). */
function makeMockService({ mock, patch = {}, dataDir } = {}) {
  const dir = dataDir || tempDir('dsh-pr-proxy-mock-')
  const service = createService({
    dataDir: dir,
    endpoints: mock?.endpoints,
    fetchImpl: globalThis.fetch,
    log: () => {},
  })
  service.configStore.applyPatch({
    sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: false, localCn: false },
    retryBaseMs: 5,
    timeoutMs: 5000,
    cacheTtlMs: 60000,
    ...patch,
  })
  return { service, dataDir: dir }
}

test('proxy 纯函数：URL 校验/脱敏、env 解析、noProxy bypass（localhost/127/::1/通配/端口/后缀）、Windows 注册表/PAC/SOCKS', () => {
  // URL validation
  assert.deepEqual(validateProxyUrl('http://127.0.0.1:10808'), { ok: true, url: 'http://127.0.0.1:10808' })
  assert.deepEqual(validateProxyUrl('https://proxy.corp:8443/'), { ok: true, url: 'https://proxy.corp:8443' })
  assert.deepEqual(validateProxyUrl(''), { ok: true, url: '' })
  assert.equal(validateProxyUrl('socks5://127.0.0.1:1080').ok, false)
  assert.match(validateProxyUrl('socks5://127.0.0.1:1080').error, /http:\/\/ 或 https:\/\/|SOCKS/)
  assert.match(validateProxyUrl('socks://127.0.0.1:1080').error, /SOCKS/)
  assert.match(validateProxyUrl('http://alice:s3cret@proxy.local:8080').error, /内嵌/)
  assert.equal(validateProxyUrl('not a url').ok, false)
  assert.equal(validateProxyUrl('ftp://proxy.local:21').ok, false)
  // Masking strips userinfo/path/query
  assert.equal(maskProxyUrl('http://alice:s3cret@proxy.local:8080/path?x=1'), 'http://proxy.local:8080')
  assert.equal(maskProxyUrl('socks5://alice:secret@127.0.0.1:1080'), '')

  // Env resolution order and case-insensitivity
  const e1 = envProxyInfo({ https_proxy: 'http://127.0.0.1:10808', HTTP_PROXY: 'http://127.0.0.1:10809' })
  assert.equal(e1.found, true)
  assert.equal(e1.source, 'env:HTTPS_PROXY')
  assert.equal(e1.proxyUrl, 'http://127.0.0.1:10808')
  assert.equal(envProxyInfo({ HTTP_PROXY: 'http://127.0.0.1:10809' }).proxyUrl, 'http://127.0.0.1:10809')
  assert.equal(envProxyInfo({ all_proxy: 'http://127.0.0.1:10810' }).proxyUrl, 'http://127.0.0.1:10810')
  assert.equal(envProxyInfo({}).found, false)
  const socksEnv = envProxyInfo({ ALL_PROXY: 'socks5://127.0.0.1:1080' })
  assert.equal(socksEnv.found, true)
  assert.equal(socksEnv.proxyUrl, '')
  assert.equal(socksEnv.error.code, 'PROXY_UNAVAILABLE')
  assert.match(socksEnv.error.message, /SOCKS|http/)
  assert.equal(envNoProxy({ no_proxy: 'localhost,.corp' }), 'localhost,.corp')

  // Always-bypassed hosts
  for (const u of ['http://localhost:3000/x', 'http://127.0.0.1:9/x', 'http://127.5.6.7:8080/x', 'http://[::1]:8080/x', 'http://foo.localhost/x']) {
    assert.equal(isAlwaysBypassed(new URL(u).hostname), true, u)
    assert.equal(shouldBypassProxy(u, ''), true, u)
  }
  assert.equal(isAlwaysBypassed('example.com'), false)

  // noProxy exact / suffix / wildcard / port / comma & semicolon
  assert.equal(shouldBypassProxy('https://example.com/x', 'example.com'), true)
  assert.equal(shouldBypassProxy('https://api.example.com/x', '.example.com'), true)
  assert.equal(shouldBypassProxy('https://api.example.com/x', 'example.com'), true)
  assert.equal(shouldBypassProxy('https://notexample.com/x', 'example.com'), false)
  assert.equal(shouldBypassProxy('https://a.internal.test/x', '*.internal.test'), true)
  assert.equal(shouldBypassProxy('https://internal.test/x', '*.internal.test'), false)
  assert.equal(shouldBypassProxy('https://foo.test:8443/x', 'foo.test:8443'), true)
  assert.equal(shouldBypassProxy('https://foo.test:443/x', 'foo.test:8443'), false)
  assert.equal(shouldBypassProxy('https://a.test/x', 'localhost, a.test; b.test'), true)
  assert.equal(shouldBypassProxy('https://b.test/x', 'localhost, a.test; b.test'), true)
  assert.equal(shouldBypassProxy('https://c.test/x', '*'), true)
  assert.equal(shouldBypassProxy('https://c.test/x', 'other.test'), false)

  // Windows registry value parsing
  const regText = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=127.0.0.1:8081;https=127.0.0.1:8082',
    '    ProxyOverride    REG_SZ    <local>;*.corp.example',
    '    AutoConfigURL    REG_SZ    ',
    '',
  ].join('\r\n')
  const reg = parseRegQueryOutput(regText)
  assert.equal(reg.ProxyEnable, 1)
  assert.equal(reg.ProxyServer, 'http=127.0.0.1:8081;https=127.0.0.1:8082')
  assert.equal(reg.ProxyOverride, '<local>;*.corp.example')
  const win = parseWindowsProxyInfo(reg)
  assert.equal(win.proxyEnable, true)
  assert.equal(win.proxyServer, 'http=127.0.0.1:8081;https=127.0.0.1:8082')
  assert.equal(win.pac, '')
  // Scheme selection
  assert.deepEqual(parseProxyServerFor(win.proxyServer, 'https:'), { ok: true, url: 'http://127.0.0.1:8082' })
  assert.deepEqual(parseProxyServerFor(win.proxyServer, 'http:'), { ok: true, url: 'http://127.0.0.1:8081' })
  assert.deepEqual(parseProxyServerFor('127.0.0.1:7890', 'https:'), { ok: true, url: 'http://127.0.0.1:7890' })
  // SOCKS rejected
  const socksOnly = parseProxyServerFor('socks=127.0.0.1:1080', 'https:')
  assert.equal(socksOnly.ok, false)
  assert.equal(socksOnly.error.code, 'PROXY_UNAVAILABLE')
  assert.match(socksOnly.error.message, /SOCKS/)
  const socksScheme = parseProxyServerFor('socks5://127.0.0.1:1080', 'https:')
  assert.equal(socksScheme.ok, false)
  // PAC detection: ProxyEnable=0 + AutoConfigURL
  const pacOnly = parseWindowsProxyInfo({ ProxyEnable: 0, ProxyServer: '', ProxyOverride: '', AutoConfigURL: 'http://pac.local/proxy.pac' })
  assert.equal(pacOnly.proxyEnable, false)
  assert.equal(pacOnly.pac, 'http://pac.local/proxy.pac')
  assert.equal(parseWindowsProxyInfo(null), null)

  // redactSecrets strips URL userinfo
  const red = redactSecrets('connect error http://alice:s3cret@proxy.example:8080/path')
  assert.equal(red.includes('alice'), false)
  assert.equal(red.includes('s3cret'), false)
  assert.match(red, /\/\/\[REDACTED\]@proxy\.example:8080/)
})

test('transport：显式 fetchImpl 优先且不解析代理/不调 reg/不加载 undici；未解析前 describe 不探测系统代理', async () => {
  const calls = { injected: 0, read: 0, load: 0 }
  const fake = makeFakeUndici(() => resp(200, 'PROXY'))
  const injected = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    fetchImpl: async (url, init) => {
      calls.injected += 1
      assert.equal(url, 'https://api.openalex.org/x')
      assert.equal(init.headers.a, 'b')
      return resp(200, 'injected')
    },
    env: { HTTPS_PROXY: 'http://127.0.0.1:10808' },
    readSystemProxy: async () => {
      calls.read += 1
      return { ProxyEnable: 1, ProxyServer: '127.0.0.1:9' }
    },
    loadUndici: async () => {
      calls.load += 1
      return fake.mod
    },
  })
  const res = await injected.fetch('https://api.openalex.org/x', { headers: { a: 'b' } })
  assert.equal(await res.text(), 'injected')
  assert.equal(calls.injected, 1)
  assert.equal(calls.read, 0, 'injected fetch must not read system proxy')
  assert.equal(calls.load, 0, 'injected fetch must not load undici')
  assert.equal(fake.log.agents.length, 0)
  assert.equal(fake.log.fetches.length, 0)
  const d = injected.describe()
  assert.equal(d.via, 'direct')
  assert.equal(d.injected, true)
  assert.equal((await injected.resolve('https://api.openalex.org/x')).source, 'injected')

  // Lazy: constructing + describe + config read never probe reg/env-resolved agent.
  let reg = 0
  let load = 0
  const lazy = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    env: {},
    readSystemProxy: async () => {
      reg += 1
      return { ProxyEnable: 1, ProxyServer: '127.0.0.1:18080' }
    },
    loadUndici: async () => {
      load += 1
      return fake.mod
    },
  })
  assert.equal(reg, 0)
  assert.equal(load, 0)
  const dl = lazy.describe()
  assert.equal(dl.via, 'unresolved')
  assert.equal(dl.proxyHost, '')
  assert.equal(dl.mode, 'auto')
  assert.equal(reg, 0, 'describe() must not probe the Windows registry')
  assert.equal(load, 0)
  assert.equal(fake.log.agents.length, 0)
})

test('transport：auto 命中 env 代理→同模块 fetch+dispatcher、复用 1 个 ProxyAgent、Basic token、脱敏 describe、close', async () => {
  let creds = { proxy: { username: 'agent-user', password: 'PROXY-SECRET-PASS' } }
  const fake = makeFakeUndici(() => resp(200, '{"ok":true}'))
  let reg = 0
  const t = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    env: { HTTPS_PROXY: 'http://127.0.0.1:18080' },
    readSystemProxy: async () => {
      reg += 1
      return null
    },
    loadUndici: async () => fake.mod,
    getCredentials: () => creds,
  })
  const routes = []
  const r1 = await t.fetch('https://api.openalex.org/a', { method: 'GET', headers: { x: '1' } }, { onRoute: (r) => routes.push(r) })
  const r2 = await t.fetch('https://api.openalex.org/b', { method: 'GET' }, { onRoute: (r) => routes.push(r) })
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(reg, 0, 'env proxy short-circuits registry read')
  assert.equal(fake.log.agents.length, 1, 'one cached ProxyAgent reused')
  assert.equal(fake.log.agents[0].uri, 'http://127.0.0.1:18080')
  assert.equal(fake.log.agents[0].token, 'Basic ' + Buffer.from('agent-user:PROXY-SECRET-PASS').toString('base64'))
  assert.equal(fake.log.fetches.length, 2)
  assert.ok(fake.log.fetches[0].dispatcher instanceof fake.mod.ProxyAgent)
  assert.equal(fake.log.fetches[0].init.headers.x, '1')
  assert.equal(routes[0].via, 'proxy')
  assert.equal(routes[0].proxyHost, '127.0.0.1:18080')
  assert.equal(routes[0].source, 'env:HTTPS_PROXY')
  assert.equal(routes[1].via, 'proxy')
  const d = t.describe()
  assert.equal(d.via, 'proxy')
  assert.equal(d.proxyHost, '127.0.0.1:18080')
  assert.equal(d.url, '')
  assert.equal(d.error, null)
  const dj = JSON.stringify(d)
  assert.equal(dj.includes('PROXY-SECRET-PASS'), false)
  assert.equal(dj.includes('agent-user'), false)
  assert.equal(dj.includes('Basic '), false)

  // resolve() reflects route without sending a request
  const resolved = await t.resolve('https://api.openalex.org/c')
  assert.equal(resolved.via, 'proxy')
  assert.equal(resolved.proxyHost, '127.0.0.1:18080')
  assert.equal(fake.log.fetches.length, 2)

  // Credential change -> new agent, old closed
  creds = { proxy: { username: 'other-user', password: 'NEW-PASS' } }
  await t.fetch('https://api.openalex.org/d', {})
  assert.equal(fake.log.agents.length, 2)
  assert.equal(fake.log.agents[1].token, 'Basic ' + Buffer.from('other-user:NEW-PASS').toString('base64'))
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(fake.log.closed.length, 1, 'old agent closed after token change')

  await t.close()
  assert.equal(fake.log.closed.length, 2)
  await t.dispose()
  assert.equal(fake.log.closed.length, 2, 'close/dispose is idempotent')
})

test('transport：off/localhost/127/::1/noProxy 走 globalThis.fetch 直连；auto 无代理/注册表失败降级直连', async () => {
  let loaded = 0
  const fake = makeFakeUndici(() => resp(200, 'PROXY'))
  const off = createHttpTransport({
    config: { proxy: { mode: 'off' } },
    env: { HTTPS_PROXY: 'http://127.0.0.1:18080' },
    readSystemProxy: async () => {
      throw new Error('reg should not be called in off mode')
    },
    loadUndici: async () => {
      loaded += 1
      return fake.mod
    },
  })
  await withGlobalFetch(null, async (calls) => {
    const res = await off.fetch('https://api.openalex.org/x', { headers: { 'x-a': '1' } })
    assert.equal(await res.text(), 'DIRECT')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://api.openalex.org/x')
    assert.equal(calls[0].init.headers['x-a'], '1')
  })
  assert.equal(loaded, 0)
  assert.equal(fake.log.fetches.length, 0)
  assert.equal(off.describe().via, 'direct')
  assert.equal(off.describe().source, 'off')

  const fake2 = makeFakeUndici(() => resp(200, 'PROXY'))
  let loaded2 = 0
  const auto = createHttpTransport({
    config: { proxy: { mode: 'auto', noProxy: 'bypass.example' } },
    env: { HTTPS_PROXY: 'http://127.0.0.1:18080' },
    readSystemProxy: async () => null,
    loadUndici: async () => {
      loaded2 += 1
      return fake2.mod
    },
  })
  let calls
  await withGlobalFetch(null, async (c) => {
    calls = c
    await auto.fetch('http://127.0.0.1:5555/x')
    await auto.fetch('http://localhost:5555/x')
    await auto.fetch('http://[::1]:5555/x')
    await auto.fetch('https://bypass.example/x')
    await auto.fetch('http://127.8.9.10/x')
  })
  assert.equal(calls.length, 5)
  assert.equal(loaded2, 0, 'bypass hosts must never load undici or build a ProxyAgent')
  assert.equal(fake2.log.fetches.length, 0)

  // auto with no env/registry -> direct
  let regCalls = 0
  let loaded3 = 0
  const autoDirect = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    env: {},
    readSystemProxy: async () => {
      regCalls += 1
      return null
    },
    loadUndici: async () => {
      loaded3 += 1
      return fake2.mod
    },
  })
  await withGlobalFetch(null, async (calls) => {
    const res = await autoDirect.fetch('https://api.openalex.org/x')
    assert.equal(await res.text(), 'DIRECT')
    assert.equal(calls.length, 1)
  })
  assert.equal(regCalls, 1)
  assert.equal(loaded3, 0)
  assert.equal(autoDirect.describe().via, 'direct')

  // registry read failure degrades to direct (no throw, no ProxyAgent)
  let loaded4 = 0
  const regFail = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    env: {},
    readSystemProxy: async () => {
      throw new Error('reg.exe timeout')
    },
    loadUndici: async () => {
      loaded4 += 1
      return fake2.mod
    },
  })
  await withGlobalFetch(null, async (calls) => {
    const res = await regFail.fetch('https://api.openalex.org/x')
    assert.equal(await res.text(), 'DIRECT')
    assert.equal(calls.length, 1)
  })
  assert.equal(loaded4, 0)
})

test('transport：Windows 注册表自动代理（按协议选 http=/https=；ProxyOverride 转 noProxy；45s 缓存）', async () => {
  const fake = makeFakeUndici(() => resp(200, 'PROXY'))
  let regCalls = 0
  const t = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    env: {},
    readSystemProxy: async () => {
      regCalls += 1
      return {
        ProxyEnable: 1,
        ProxyServer: 'http=127.0.0.1:8081;https=127.0.0.1:8082',
        ProxyOverride: 'localhost;*.corp',
        AutoConfigURL: '',
      }
    },
    loadUndici: async () => fake.mod,
  })
  let calls
  await withGlobalFetch(null, async (c) => {
    calls = c
    await t.fetch('https://api.openalex.org/a')
    assert.equal(t.describe().via, 'proxy')
    assert.equal(t.describe().proxyHost, '127.0.0.1:8082')
    assert.equal(t.describe().source, 'registry')
    await t.fetch('http://plain.example.org/a')
    await t.fetch('https://svc.corp/a')
  })
  assert.equal(regCalls, 1, 'system proxy lookup cached (45s TTL)')
  assert.equal(calls.length, 1, '*.corp bypassed to globalThis.fetch')
  assert.match(calls[0].url, /svc\.corp/)
  assert.equal(fake.log.fetches.length, 2)
  assert.equal(fake.log.agents[0].uri, 'http://127.0.0.1:8082')
  assert.equal(fake.log.agents[1].uri, 'http://127.0.0.1:8081')
  assert.equal(t.describe().via, 'direct', 'describe reflects last bypassed request')

  // TTL=0 re-reads registry and picks up env proxy change
  const env = {}
  let reg2 = 0
  const fake2 = makeFakeUndici(() => resp(200, 'PROXY'))
  const t2 = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    env,
    readSystemProxy: async () => {
      reg2 += 1
      return null
    },
    loadUndici: async () => fake2.mod,
    resolveTtlMs: 0,
  })
  await withGlobalFetch(null, async () => {
    await t2.fetch('https://api.openalex.org/one')
  })
  env.HTTP_PROXY = 'http://127.0.0.1:18086'
  await t2.fetch('https://api.openalex.org/two')
  assert.equal(reg2, 1, 'env short-circuits registry on re-resolution')
  assert.equal(fake2.log.fetches.length, 1)
  assert.equal(fake2.log.agents[0].uri, 'http://127.0.0.1:18086')
})

test('transport fail-closed：PAC/SOCKS/undici 缺失（或坏模块）→ PROXY_UNAVAILABLE，不静默直连', async () => {
  const fake = makeFakeUndici(() => resp(200, 'PROXY'))
  // PAC: ProxyEnable=0 + AutoConfigURL
  const pac = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    env: {},
    readSystemProxy: async () => ({ ProxyEnable: 0, ProxyServer: '', ProxyOverride: '', AutoConfigURL: 'http://pac.local/proxy.pac' }),
    loadUndici: async () => fake.mod,
  })
  await withGlobalFetch(null, async (calls) => {
    await assert.rejects(
      () => pac.fetch('https://api.openalex.org/x'),
      (e) => e.code === 'PROXY_UNAVAILABLE' && /PAC|AutoConfigURL/.test(e.message),
    )
    assert.equal(calls.length, 0, 'PAC must not silently go direct')
  })
  assert.equal(fake.log.fetches.length, 0)
  assert.equal(fake.log.agents.length, 0)
  const dp = pac.describe()
  assert.equal(dp.via, 'proxy')
  assert.equal(dp.error.code, 'PROXY_UNAVAILABLE')
  assert.match(dp.error.message, /PAC|AutoConfigURL/)

  // SOCKS env
  const socks = createHttpTransport({
    config: { proxy: { mode: 'auto' } },
    env: { ALL_PROXY: 'socks5://127.0.0.1:1080' },
    readSystemProxy: async () => null,
    loadUndici: async () => fake.mod,
  })
  await withGlobalFetch(null, async (calls) => {
    await assert.rejects(() => socks.fetch('https://api.openalex.org/x'), (e) => e.code === 'PROXY_UNAVAILABLE' && /SOCKS|http/.test(e.message))
    assert.equal(calls.length, 0)
  })

  // undici unavailable -> PROXY_UNAVAILABLE, no direct fetch
  const noUndici = createHttpTransport({
    config: { proxy: { mode: 'manual', url: 'http://127.0.0.1:18080' } },
    env: {},
    readSystemProxy: async () => null,
    loadUndici: async () => null,
  })
  await withGlobalFetch(null, async (calls) => {
    await assert.rejects(
      () => noUndici.fetch('https://api.openalex.org/x'),
      (e) => e.code === 'PROXY_UNAVAILABLE' && /undici|拒绝直连/.test(e.message),
    )
    assert.equal(calls.length, 0, 'must not fall back to direct when undici is missing')
  })

  // loader throws / returns incomplete module
  const throwLoader = createHttpTransport({
    config: { proxy: { mode: 'manual', url: 'http://127.0.0.1:18080' } },
    env: {},
    loadUndici: async () => {
      throw new Error('cannot resolve undici')
    },
  })
  await withGlobalFetch(null, async (calls) => {
    await assert.rejects(() => throwLoader.fetch('https://api.openalex.org/x'), (e) => e.code === 'PROXY_UNAVAILABLE')
    assert.equal(calls.length, 0)
  })
  const badLoader = createHttpTransport({
    config: { proxy: { mode: 'manual', url: 'http://127.0.0.1:18080' } },
    env: {},
    loadUndici: async () => ({ fetch: async () => resp(200, 'x') }),
  })
  await withGlobalFetch(null, async (calls) => {
    await assert.rejects(() => badLoader.fetch('https://api.openalex.org/x'), (e) => e.code === 'PROXY_UNAVAILABLE')
    assert.equal(calls.length, 0)
  })
})

test('http.js：网络错误映射与提示（timeout/proxy_auth/proxy_unreachable/cert/invalid_arg/PROXY_UNAVAILABLE），确定性错误不重试', async () => {
  assert.equal(networkCode({ code: 'UND_ERR_CONNECT_TIMEOUT' }), 'NETWORK_TIMEOUT')
  assert.equal(networkCode({ code: 'UND_ERR_PRX_CONN' }, { via: 'proxy' }), 'PROXY_UNREACHABLE')
  assert.equal(networkCode({ cause: { code: 'ECONNREFUSED' } }, { via: 'proxy' }), 'PROXY_UNREACHABLE')
  assert.equal(networkCode({ cause: { code: 'ECONNREFUSED' } }, { via: 'direct' }), 'NETWORK_PROXY')
  assert.equal(networkCode({ cause: { code: 'ENOTFOUND' } }, { via: 'direct' }), 'NETWORK_PROXY')
  assert.equal(networkCode({ cause: { code: 'ENOTFOUND' } }, { via: 'proxy' }), 'PROXY_UNREACHABLE')
  assert.equal(networkCode({ cause: { code: 'CERT_HAS_EXPIRED' } }, { via: 'proxy' }), 'CERT_HAS_EXPIRED')
  assert.equal(networkCode({ cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }, { via: 'proxy' }), 'CERT_ERROR')
  assert.equal(networkCode({ code: 'UND_ERR_INVALID_ARG' }), 'UND_ERR_INVALID_ARG')
  assert.equal(networkCode({ code: 'PROXY_UNAVAILABLE' }), 'PROXY_UNAVAILABLE')
  assert.equal(networkCode({ cause: { message: 'Proxy response (407) !== 200 when HTTP Tunneling' } }, { via: 'proxy' }), 'PROXY_AUTH')
  assert.equal(networkCode({}, { timedOut: true }), 'NETWORK_TIMEOUT')
  assert.match(networkHint('NETWORK_PROXY', { via: 'direct' }), /设置→网络代理/)
  assert.match(networkHint('NETWORK_TIMEOUT', { via: 'direct' }), /设置→网络代理/)
  assert.match(networkHint('NETWORK_TIMEOUT', { via: 'proxy' }), /代理地址|代理/)
  assert.match(networkHint('PROXY_UNREACHABLE', { via: 'proxy' }), /代理地址/)
  assert.match(networkHint('PROXY_AUTH', { via: 'proxy' }), /用户名\/密码/)
  assert.match(networkHint('PROXY_UNAVAILABLE', { via: 'proxy' }), /undici|拒绝直连/)
  assert.match(networkHint('CERT_HAS_EXPIRED', { via: 'proxy' }), /证书/)
  assert.equal(isNonRetryableNetworkCode('PROXY_UNREACHABLE'), true)
  assert.equal(isNonRetryableNetworkCode('PROXY_AUTH'), true)
  assert.equal(isNonRetryableNetworkCode('CERT_HAS_EXPIRED'), true)
  assert.equal(isNonRetryableNetworkCode('UND_ERR_INVALID_ARG'), true)
  assert.equal(isNonRetryableNetworkCode('PROXY_UNAVAILABLE'), true)
  assert.equal(isNonRetryableNetworkCode('NETWORK_TIMEOUT'), false)

  // Direct network failure -> code stays NETWORK (backward compat), errorCode/hint/attempts added.
  const directError = new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }),
  })
  await assert.rejects(
    () => fetchText(async () => { throw directError }, 'https://api.openalex.org/x', { retries: 0, retryBaseMs: 1, label: 't' }),
    (e) => {
      assert.equal(e.code, 'NETWORK')
      assert.equal(e.errorCode, 'NETWORK_PROXY')
      assert.equal(e.causeCode, 'ECONNREFUSED')
      assert.match(e.hint, /设置→网络代理/)
      assert.match(e.message, /ECONNREFUSED/)
      assert.equal(e.attempts.length, 1)
      assert.equal(e.attempts[0].errorCode, 'NETWORK_PROXY')
      assert.equal(e.attempts[0].causeCode, 'ECONNREFUSED')
      assert.match(e.attempts[0].error, /ECONNREFUSED/)
      assert.match(e.attempts[0].hint, /设置→网络代理/)
      return true
    },
  )

  function proxyFailingTransport(makeError) {
    const fake = makeFakeUndici(async () => {
      throw makeError()
    })
    return {
      transport: createHttpTransport({
        config: { proxy: { mode: 'manual', url: 'http://127.0.0.1:18080' } },
        env: {},
        loadUndici: async () => fake.mod,
      }),
      fake,
    }
  }

  // UND_ERR_PRX_CONN -> PROXY_UNREACHABLE, 1 attempt even with retries:3
  {
    const { transport, fake } = proxyFailingTransport(() => {
      const err = new TypeError('fetch failed')
      err.cause = Object.assign(new Error('proxy connect failed'), { code: 'UND_ERR_PRX_CONN' })
      return err
    })
    await assert.rejects(
      () => fetchText(transport.fetch, 'https://api.openalex.org/x', { retries: 3, retryBaseMs: 1 }),
      (e) => {
        assert.equal(e.code, 'NETWORK')
        assert.equal(e.errorCode, 'PROXY_UNREACHABLE')
        assert.match(e.hint, /代理地址/)
        assert.equal(e.via, 'proxy')
        assert.equal(e.proxyHost, '127.0.0.1:18080')
        assert.equal(e.attempts.length, 1)
        assert.equal(e.attempts[0].errorCode, 'PROXY_UNREACHABLE')
        assert.equal(e.attempts[0].via, 'proxy')
        assert.equal(e.attempts[0].proxyHost, '127.0.0.1:18080')
        return true
      },
    )
    assert.equal(fake.log.fetches.length, 1)
  }

  // Proxy auth 407 -> PROXY_AUTH, 1 attempt, hint points to proxy username/password
  {
    const { transport } = proxyFailingTransport(() => {
      const err = new TypeError('fetch failed')
      err.cause = new Error('Proxy response (407) !== 200 when HTTP Tunneling')
      return err
    })
    await assert.rejects(
      () => fetchText(transport.fetch, 'https://api.openalex.org/x', { retries: 2, retryBaseMs: 1 }),
      (e) => {
        assert.equal(e.errorCode, 'PROXY_AUTH')
        assert.match(e.hint, /用户名\/密码/)
        assert.equal(e.attempts.length, 1)
        return true
      },
    )
  }

  // Certificate error -> CERT_*, 1 attempt, hint mentions 证书
  {
    const { transport } = proxyFailingTransport(() => {
      const err = new TypeError('fetch failed')
      err.cause = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })
      return err
    })
    await assert.rejects(
      () => fetchText(transport.fetch, 'https://api.openalex.org/x', { retries: 2, retryBaseMs: 1 }),
      (e) => {
        assert.equal(e.errorCode, 'CERT_HAS_EXPIRED')
        assert.match(e.hint, /证书/)
        assert.equal(e.attempts.length, 1)
        return true
      },
    )
  }

  // UND_ERR_INVALID_ARG from ProxyAgent constructor -> no retry, actionable hint
  {
    const fake = makeFakeUndici()
    const badAgent = class {
      constructor() {
        const err = new Error('invalid proxy argument')
        err.code = 'UND_ERR_INVALID_ARG'
        throw err
      }
    }
    const fakeMod = { ProxyAgent: badAgent, fetch: fake.mod.fetch }
    const transport = createHttpTransport({
      config: { proxy: { mode: 'manual', url: 'http://127.0.0.1:18080' } },
      env: {},
      loadUndici: async () => fakeMod,
    })
    await assert.rejects(
      () => fetchText(transport.fetch, 'https://api.openalex.org/x', { retries: 2, retryBaseMs: 1 }),
      (e) => {
        assert.equal(e.errorCode, 'UND_ERR_INVALID_ARG')
        assert.match(e.hint, /代理参数无效/)
        assert.equal(e.attempts.length, 1)
        return true
      },
    )
  }

  // Timeout through proxy keeps code TIMEOUT, adds NETWORK_TIMEOUT/errorCode/hint/via on record
  {
    const fake = makeFakeUndici((url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
      })
    }))
    const transport = createHttpTransport({
      config: { proxy: { mode: 'manual', url: 'http://127.0.0.1:18080' } },
      env: {},
      loadUndici: async () => fake.mod,
    })
    await assert.rejects(
      () => fetchText(transport.fetch, 'https://api.openalex.org/x', { timeoutMs: 25, retries: 2, retryBaseMs: 1 }),
      (e) => {
        assert.equal(e.code, 'TIMEOUT')
        assert.equal(e.errorCode, 'NETWORK_TIMEOUT')
        assert.match(e.hint, /代理/)
        assert.equal(e.via, 'proxy')
        assert.equal(e.attempts.length, 1)
        assert.equal(e.attempts[0].error, 'timeout')
        assert.equal(e.attempts[0].errorCode, 'NETWORK_TIMEOUT')
        assert.equal(e.attempts[0].via, 'proxy')
        assert.equal(e.attempts[0].proxyHost, '127.0.0.1:18080')
        return true
      },
    )
  }
})

test('JSON 解析失败：googlePatents / epoOps / uspto 均带 attempts，requests/outbound/audit 计数一致（各 1）', async (t) => {
  // googlePatents
  {
    const mock = await startMock()
    t.after(() => mock.close())
    const { service } = makeMockService({ mock, patch: { sources: { ...SOURCES_OFF, googlePatents: true } } })
    mock.failNext.googlePatentsSearch = { times: 99, status: 200, contentType: 'application/json', body: '<html>not json</html>' }
    const r = await service.search({ query: 'battery', sources: ['googlePatents'] })
    assert.equal(r.sourceStatus.googlePatents.status, 'error')
    assert.equal(r.sourceStatus.googlePatents.requests, 1)
    assert.equal(r.outboundRequests, 1)
    assert.equal(r.outboundAudit.length, 1)
    assert.equal(r.outboundAudit[0].source, 'googlePatents')
    assert.match(r.sourceStatus.googlePatents.note, /非 JSON/)
    assert.equal(mock.total(), 1)
  }
  // epoOps (prime token cache first, then non-JSON search response = 1 outbound attempt)
  {
    const mock = await startMock()
    t.after(() => mock.close())
    const { service } = makeMockService({ mock, patch: { sources: { ...SOURCES_OFF, epoOps: true } } })
    service.configStore.applyCredentialPatch({ epoOps: { consumerKey: 'k', consumerSecret: 's' } })
    const first = await service.search({ query: 'battery', sources: ['epoOps'], refresh: true })
    assert.equal(first.sourceStatus.epoOps.status, 'ok')
    mock.resetCounts()
    mock.failNext.epoOps = { times: 99, status: 200, contentType: 'application/json', body: 'not json' }
    const r = await service.search({ query: 'battery', sources: ['epoOps'], refresh: true })
    assert.equal(r.sourceStatus.epoOps.status, 'error')
    assert.equal(r.sourceStatus.epoOps.requests, 1)
    assert.equal(r.outboundRequests, 1)
    assert.equal(r.outboundAudit.length, 1)
    assert.equal(r.outboundAudit[0].source, 'epoOps')
    assert.match(r.sourceStatus.epoOps.note, /非 JSON/)
    assert.equal(mock.total(), 1)
  }
  // uspto
  {
    const mock = await startMock()
    t.after(() => mock.close())
    const { service } = makeMockService({ mock, patch: { sources: { ...SOURCES_OFF, uspto: true } } })
    service.configStore.applyCredentialPatch({ uspto: { apiKey: 'mock-uspto-key' } })
    mock.failNext.uspto = { times: 99, status: 200, contentType: 'application/json', body: 'not json' }
    const r = await service.search({ query: 'battery', sources: ['uspto'] })
    assert.equal(r.sourceStatus.uspto.status, 'error')
    assert.equal(r.sourceStatus.uspto.requests, 1)
    assert.equal(r.outboundRequests, 1)
    assert.equal(r.outboundAudit.length, 1)
    assert.equal(r.outboundAudit[0].source, 'uspto')
    assert.match(r.sourceStatus.uspto.note, /非 JSON/)
    assert.equal(mock.total(), 1)
  }
})

test('testConnection：refresh:true 绕过预置缓存（缓存命中后 fetch 失败仍报失败且 requests>0）', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeMockService({ mock, patch: { sources: { ...SOURCES_OFF, googlePatents: true } } })
  const first = await service.testConnection('googlePatents')
  assert.equal(first.tested.googlePatents.status, 'ok')
  assert.equal(first.tested.googlePatents.requests, 1)
  assert.equal(mock.counts.googlePatentsSearch, 1)
  assert.equal(typeof first.tested.googlePatents.via, 'string')
  assert.equal(typeof first.tested.googlePatents.hint, 'string')
  assert.equal(typeof first.tested.googlePatents.errorCode, 'string')

  // Probe cache for ('sodium ion battery', en, 1) is warm now; make live fetch fail.
  mock.resetCounts()
  mock.failNext.googlePatentsSearch = { times: 99, status: 404, contentType: 'application/json', body: 'gone' }
  const second = await service.testConnection('googlePatents')
  assert.equal(second.tested.googlePatents.status, 'error')
  assert.ok(second.tested.googlePatents.requests > 0, 'must bypass cached probe result')
  assert.equal(mock.counts.googlePatentsSearch, 1)
  assert.match(second.tested.googlePatents.note, /404/)
  assert.equal(typeof second.tested.googlePatents.errorCode, 'string')
  assert.equal(typeof second.tested.googlePatents.via, 'string')
  assert.equal(typeof second.tested.googlePatents.hint, 'string')
})

test('testProxy（service）：strict/off/auto 无代理零外呼；直连/代理/503/407/不可达/缺失/凭据/状态回填', async () => {
  // strict -> disabled, zero resolution/agent/fetch
  {
    const fake = makeFakeUndici(() => resp(200, 'PROXY'))
    let reg = 0
    let load = 0
    const { service } = createProxyService({
      proxy: { mode: 'auto' },
      env: { HTTPS_PROXY: 'http://127.0.0.1:18080' },
      readSystemProxy: async () => {
        reg += 1
        return { ProxyEnable: 1, ProxyServer: '127.0.0.1:18080' }
      },
      loadUndici: async () => {
        load += 1
        return fake.mod
      },
      patch: { privacyMode: 'strict', sources: { ...SOURCES_OFF, googlePatents: true } },
    })
    await withGlobalFetch(null, async (globalCalls) => {
      const r = await service.config({ action: 'testProxy' })
      assert.equal(r.status, 'disabled')
      assert.equal(r.requests, 0)
      assert.equal(reg, 0)
      assert.equal(load, 0)
      assert.equal(fake.log.fetches.length, 0)
      assert.equal(fake.log.agents.length, 0)
      // status/config must not probe either
      const st = await service.status()
      assert.equal(st.proxy.resolved.via, 'unresolved')
      assert.equal(reg, 0)
      assert.equal(load, 0)
      // strict search is offline and makes zero requests
      const sr = await service.search({ query: 'battery', sources: ['googlePatents'] })
      assert.equal(sr.outboundRequests, 0)
      assert.equal(globalCalls.length, 0, 'strict must not call globalThis.fetch')
    })
    assert.equal(reg, 0)
    assert.equal(load, 0)
    assert.equal(fake.log.fetches.length, 0)
    assert.equal(fake.log.agents.length, 0)
  }

  // off -> no_proxy, no request, no reg/undici
  {
    const fake = makeFakeUndici(() => resp(200, 'PROXY'))
    let reg = 0
    let load = 0
    const { service } = createProxyService({
      proxy: { mode: 'off' },
      env: { HTTPS_PROXY: 'http://127.0.0.1:18080' },
      readSystemProxy: async () => {
        reg += 1
        return null
      },
      loadUndici: async () => {
        load += 1
        return fake.mod
      },
    })
    await withGlobalFetch(null, async (calls) => {
      const r = await service.config({ action: 'testProxy' })
      assert.equal(r.status, 'no_proxy')
      assert.equal(r.requests, 0)
      assert.equal(r.ok, true)
      assert.match(r.note, /直连/)
      assert.equal(calls.length, 0, 'no_proxy probe must not send any request')
    })
    assert.equal(reg, 0)
    assert.equal(load, 0)
    assert.equal(fake.log.fetches.length, 0)
  }

  // auto without proxy -> no_proxy, and status before probe doesn't resolve
  {
    const fake = makeFakeUndici(() => resp(200, 'PROXY'))
    let reg = 0
    let load = 0
    const { service } = createProxyService({
      proxy: { mode: 'auto' },
      env: {},
      readSystemProxy: async () => {
        reg += 1
        return null
      },
      loadUndici: async () => {
        load += 1
        return fake.mod
      },
    })
    const st0 = await service.config({ action: 'get' })
    assert.equal(reg, 0, 'config get must not probe system proxy')
    assert.equal(st0.proxy.resolved.via, 'unresolved')
    await withGlobalFetch(null, async (calls) => {
      const r = await service.config({ action: 'testProxy' })
      assert.equal(r.status, 'no_proxy')
      assert.equal(r.requests, 0)
      assert.match(r.note, /直连/)
      assert.equal(calls.length, 0)
    })
    assert.equal(reg, 1)
    assert.equal(load, 0)
    assert.equal(fake.log.fetches.length, 0)
  }

  // manual proxy -> 200 ok (1 request, dispatcher), resolved state backfilled
  {
    const fake = makeFakeUndici(() => resp(200, '{"results":[]}'))
    const { service } = createProxyService({
      proxy: { mode: 'manual', url: 'http://127.0.0.1:18080', noProxy: '' },
      loadUndici: async () => fake.mod,
    })
    const r = await service.config({ action: 'testProxy' })
    assert.equal(r.status, 'ok')
    assert.equal(r.httpStatus, 200)
    assert.equal(r.ok, true)
    assert.equal(r.requests, 1)
    assert.equal(r.via, 'proxy')
    assert.equal(r.proxyHost, '127.0.0.1:18080')
    assert.equal(r.errorCode, '')
    assert.ok(r.durationMs >= 0)
    assert.equal(fake.log.fetches.length, 1)
    assert.match(fake.log.fetches[0].url, /^http:\/\/openalex\.invalid\/works\?search=battery&per-page=1$/)
    assert.ok(fake.log.fetches[0].init.dispatcher instanceof fake.mod.ProxyAgent)
    assert.equal(r.proxy.mode, 'manual')
    assert.equal(r.proxy.hasAuth, false)
    assert.equal(r.proxy.url, 'http://127.0.0.1:18080')
    assert.equal(r.proxy.resolved.via, 'proxy')
    assert.equal(r.proxy.resolved.proxyHost, '127.0.0.1:18080')
    const state = await service.config({ action: 'get' })
    assert.equal(state.proxy.resolved.via, 'proxy')
    assert.equal(state.proxy.resolved.proxyHost, '127.0.0.1:18080')

    // 503 from target/proxy tunnel -> target_blocked (not proxy failure)
    fake.setFetch(() => resp(503, 'Service Unavailable'))
    const r503 = await service.config({ action: 'testProxy' })
    assert.equal(r503.status, 'target_blocked')
    assert.equal(r503.httpStatus, 503)
    assert.equal(r503.ok, true)
    assert.equal(r503.requests, 1)
    assert.equal(r503.errorCode, '')
    assert.match(r503.note, /503/)

    // 407 -> proxy_auth
    fake.setFetch(() => resp(407, 'Proxy Authentication Required'))
    const r407 = await service.config({ action: 'testProxy' })
    assert.equal(r407.status, 'proxy_auth')
    assert.equal(r407.httpStatus, 407)
    assert.equal(r407.ok, true, 'API envelope stays ok')
    assert.equal(r407.proxyTest.ok, false)
    assert.equal(r407.proxyTest.status, 'proxy_auth')
    assert.equal(r407.errorCode, 'PROXY_AUTH')
    assert.equal(r407.requests, 1)
    assert.match(r407.hint, /用户名\/密码/)

    // proxy unreachable (ECONNREFUSED through proxy) -> single attempt, actionable hint
    fake.setFetch(async () => {
      const err = new TypeError('fetch failed')
      err.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:18080'), { code: 'ECONNREFUSED' })
      throw err
    })
    const beforeFetchCount = fake.log.fetches.length
    const rDown = await service.config({ action: 'testProxy' })
    assert.equal(rDown.status, 'proxy_unreachable')
    assert.equal(rDown.errorCode, 'PROXY_UNREACHABLE')
    assert.equal(rDown.requests, 1)
    assert.equal(rDown.proxyTest.ok, false)
    assert.equal(rDown.via, 'proxy')
    assert.equal(rDown.proxyHost, '127.0.0.1:18080')
    assert.match(rDown.hint, /代理地址/)
    assert.equal(fake.log.fetches.length, beforeFetchCount + 1, 'at most one attempt')

    // credentials -> ProxyAgent Basic token; response/describe never leak password
    service.configStore.applyCredentialPatch({ proxy: { username: 'probe-user', password: 'PROBE-SECRET-PW' } })
    fake.setFetch(() => resp(200, '{"results":[]}'))
    fake.log.agents.length = 0
    const rAuth = await service.config({ action: 'testProxy' })
    assert.equal(rAuth.status, 'ok')
    assert.equal(rAuth.proxy.hasAuth, true)
    assert.equal(fake.log.agents.at(-1).token, 'Basic ' + Buffer.from('probe-user:PROBE-SECRET-PW').toString('base64'))
    const authJson = JSON.stringify(rAuth)
    assert.equal(authJson.includes('PROBE-SECRET-PW'), false)
    assert.equal(authJson.includes('probe-user'), false)
  }

  // undici unavailable -> proxy_unreachable/PROXY_UNAVAILABLE, fail closed
  {
    const { service } = createProxyService({
      proxy: { mode: 'manual', url: 'http://127.0.0.1:18080' },
      loadUndici: async () => null,
    })
    await withGlobalFetch(null, async (calls) => {
      const r = await service.config({ action: 'testProxy' })
      assert.equal(r.status, 'proxy_unreachable')
      assert.equal(r.errorCode, 'PROXY_UNAVAILABLE')
      assert.match(r.hint, /undici|拒绝直连/)
      assert.equal(r.proxyTest.ok, false)
      assert.ok(r.requests <= 1)
      assert.equal(calls.length, 0)
    })
  }

  // PAC -> preflight error, no request at all
  {
    const fake = makeFakeUndici(() => resp(200, 'PROXY'))
    const { service } = createProxyService({
      proxy: { mode: 'auto' },
      env: {},
      readSystemProxy: async () => ({ ProxyEnable: 0, ProxyServer: '', ProxyOverride: '', AutoConfigURL: 'http://pac.local/proxy.pac' }),
      loadUndici: async () => fake.mod,
    })
    const r = await service.config({ action: 'testProxy' })
    assert.equal(r.status, 'proxy_unreachable')
    assert.equal(r.errorCode, 'PROXY_UNAVAILABLE')
    assert.equal(r.requests, 0)
    assert.match(r.hint, /PAC|拒绝直连/)
    assert.match(r.note, /PAC|AutoConfigURL/)
    assert.equal(fake.log.fetches.length, 0)
    assert.equal(fake.log.agents.length, 0)
  }
})

test('testConnection 错误回填：代理不可达经网络提示进入 tested.errorCode/via/hint/note', async () => {
  const fake = makeFakeUndici(async () => {
    const err = new TypeError('fetch failed')
    err.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:18080'), { code: 'ECONNREFUSED' })
    throw err
  })
  const dir = tempDir('dsh-pr-proxy-conn-')
  const service = createService({
    dataDir: dir,
    endpoints: { googlePatents: { base: 'http://patents.invalid' } },
    log: () => {},
    transportOptions: {
      env: {},
      readSystemProxy: async () => null,
      loadUndici: async () => fake.mod,
    },
  })
  service.configStore.applyPatch({
    sources: { ...SOURCES_OFF, googlePatents: true },
    retryBaseMs: 5,
    timeoutMs: 3000,
    proxy: { mode: 'manual', url: 'http://127.0.0.1:18080' },
  })
  const tc = await service.testConnection('googlePatents')
  const r = tc.tested.googlePatents
  assert.equal(r.status, 'error')
  assert.equal(r.errorCode, 'PROXY_UNREACHABLE')
  assert.equal(r.via, 'proxy')
  assert.equal(r.proxyHost, '127.0.0.1:18080')
  assert.match(r.hint, /代理地址/)
  assert.match(r.note, /代理地址/)
  assert.match(r.note, /via=proxy/)
  assert.equal(r.requests, 1, 'proxy unreachable is non-retryable (1 attempt)')
  assert.equal(fake.log.fetches.length, 1)
})

test('config proxy：默认/旧配置补默认/校验/凭据只写不回显/clearCredentials/手改 userinfo 脱敏且 fail-closed', async () => {
  const dir = tempDir('dsh-pr-proxy-cfg-')
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ searchDepth: 'deep' }))
  const store = createConfigStore({ dataDir: dir })
  assert.deepEqual(store.getConfig().proxy, { mode: 'auto', url: '', noProxy: '' })
  assert.equal(store.getConfig().searchDepth, 'deep')
  assert.throws(() => store.applyPatch({ proxy: { mode: 'bogus' } }), /proxy\.mode/)
  assert.throws(() => store.applyPatch({ proxy: { url: 'socks5://127.0.0.1:1080' } }), /proxy\.url.*http/)
  assert.throws(() => store.applyPatch({ proxy: { url: 'http://u:p@127.0.0.1:8080' } }), /proxy\.url.*内嵌/)
  assert.throws(() => store.applyPatch({ proxy: { noProxy: 'x'.repeat(501) } }), /proxy\.noProxy.*过长/)
  assert.throws(() => store.applyPatch({ proxy: { bogus: 1 } }), /未知配置项：proxy\.bogus/)
  const next = store.applyPatch({ proxy: { mode: 'manual', url: 'http://127.0.0.1:10808', noProxy: 'localhost;.corp.local' } })
  assert.deepEqual(next.proxy, { mode: 'manual', url: 'http://127.0.0.1:10808', noProxy: 'localhost;.corp.local' })
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
  assert.equal(onDisk.proxy.mode, 'manual')

  // credentials proxy: write-only, empty keeps old value
  store.applyCredentialPatch({ proxy: { username: 'CFG-PROXY-USER', password: 'CFG-PROXY-PASS' } })
  assert.equal(store.getCredentials().proxy.configured, true)
  assert.equal(store.getCredentials().proxy.username, 'CFG-PROXY-USER')
  assert.equal(store.getCredentials().proxy.password, 'CFG-PROXY-PASS')
  store.applyCredentialPatch({ proxy: { username: '', password: '' } })
  assert.equal(store.getCredentials().proxy.username, 'CFG-PROXY-USER')
  assert.equal(store.getCredentials().proxy.password, 'CFG-PROXY-PASS')
  assert.throws(() => store.applyCredentialPatch({ proxy: { bogus: 'x' } }), /未知凭据项/)
  const pub = store.getPublicConfig()
  const pubJson = JSON.stringify(pub)
  assert.equal(pubJson.includes('CFG-PROXY-PASS'), false)
  assert.equal(pubJson.includes('CFG-PROXY-USER'), false)
  assert.equal(pub.proxy.mode, 'manual')
  assert.equal(pub.proxy.url, 'http://127.0.0.1:10808')
  assert.equal(pub.proxy.noProxy, 'localhost;.corp.local')
  assert.equal(pub.proxy.hasAuth, true)
  assert.equal(pub.proxy.resolved, null)
  assert.equal(pub.credentials.proxy.configured, true)
  assert.equal(pub.credentials.proxy.fromFile, true)
  assert.equal(pub.config.proxy.url, 'http://127.0.0.1:10808')
  store.clearCredentials(['proxy'])
  assert.equal(store.getCredentials().proxy.configured, false)
  assert.equal(store.getPublicConfig().credentials.proxy.configured, false)
  assert.equal(store.getPublicConfig().proxy.hasAuth, false)

  // Hand-edited config with userinfo must not leak and must fail closed.
  const dir2 = tempDir('dsh-pr-proxy-hand-')
  fs.writeFileSync(
    path.join(dir2, 'config.json'),
    JSON.stringify({ proxy: { mode: 'manual', url: 'http://HANDUSER:HANDPASS@127.0.0.1:8080' } }),
  )
  const store2 = createConfigStore({ dataDir: dir2 })
  assert.equal(store2.getConfig().proxy.mode, 'manual')
  const pub2 = store2.getPublicConfig()
  const pub2Json = JSON.stringify(pub2)
  assert.equal(pub2Json.includes('HANDPASS'), false)
  assert.equal(pub2Json.includes('HANDUSER'), false)
  assert.equal(pub2.config.proxy.url.includes('HANDUSER'), false)
  assert.equal(pub2.proxy.url.includes('HANDUSER'), false)
  const t = createHttpTransport({
    config: store2.getConfig(),
    env: {},
    readSystemProxy: async () => null,
    loadUndici: async () => ({ fetch: async () => resp(200, 'x'), ProxyAgent: class {} }),
  })
  await withGlobalFetch(null, async (calls) => {
    await assert.rejects(() => t.fetch('https://api.openalex.org/x'), (e) => e.code === 'PROXY_UNAVAILABLE')
    assert.equal(calls.length, 0)
  })
})

test('bridge testProxy：状态 200 + 脱敏（凭据/密码/userinfo 不回显）；save/clearCredentials proxy 只写', async () => {
  const fake = makeFakeUndici(() => resp(200, '{"results":[]}'))
  const service = createService({
    dataDir: tempDir('dsh-pr-proxy-bridge-'),
    endpoints: { openAlex: { base: 'http://openalex.invalid' } },
    log: () => {},
    transportOptions: {
      env: { HTTPS_PROXY: 'http://127.0.0.1:18090' },
      readSystemProxy: async () => null,
      loadUndici: async () => fake.mod,
    },
  })
  service.configStore.applyPatch({
    sources: { ...SOURCES_OFF, openAlex: true },
    retryBaseMs: 5,
    timeoutMs: 3000,
  })
  const bridge = createConnectionBridge({ service })
  const call = async (body) => {
    const req = new Request('http://127.0.0.1/api/patent-review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const res = await bridge.handleJson(req)
    const text = await res.text()
    return { status: res.status, json: JSON.parse(text), text }
  }
  const save = await call({ op: 'save', patch: {}, credentials: { proxy: { username: 'bridge-user', password: 'BRIDGE-PROXY-SECRET-9' } } })
  assert.equal(save.status, 200)
  assert.equal(save.text.includes('BRIDGE-PROXY-SECRET-9'), false)
  assert.equal(save.text.includes('bridge-user'), false)
  assert.equal(save.json.credentials.proxy.configured, true)
  assert.equal(save.json.credentials.proxy.fromFile, true)
  assert.equal(save.json.proxy.hasAuth, true)
  const st = await call({ op: 'state' })
  assert.equal(st.text.includes('BRIDGE-PROXY-SECRET-9'), false)
  assert.equal(st.json.proxy.hasAuth, true)

  const tp = await call({ op: 'testProxy' })
  assert.equal(tp.status, 200)
  assert.equal(tp.json.ok, true)
  assert.equal(tp.json.status, 'ok')
  assert.equal(tp.json.httpStatus, 200)
  assert.equal(tp.json.requests, 1)
  assert.equal(tp.json.via, 'proxy')
  assert.equal(tp.json.proxyHost, '127.0.0.1:18090')
  assert.equal(tp.text.includes('BRIDGE-PROXY-SECRET-9'), false)
  assert.equal(tp.text.includes('bridge-user'), false)
  assert.equal(tp.json.proxy.hasAuth, true)
  assert.equal(tp.json.proxy.resolved.via, 'proxy')
  assert.equal(fake.log.agents[0].token, 'Basic ' + Buffer.from('bridge-user:BRIDGE-PROXY-SECRET-9').toString('base64'))

  // Error message embedding URL userinfo must be redacted in testProxy response.
  fake.setFetch(async () => {
    const err = new TypeError('fetch failed')
    err.cause = Object.assign(new Error('connect ECONNREFUSED http://leakuser:LEAKPASS@127.0.0.1:18090'), { code: 'ECONNREFUSED' })
    throw err
  })
  const tp2 = await call({ op: 'testProxy' })
  assert.equal(tp2.status, 200)
  assert.equal(tp2.json.status, 'proxy_unreachable')
  assert.equal(tp2.text.includes('LEAKPASS'), false, 'bridge must not echo proxy URL userinfo/password')
  assert.equal(tp2.text.includes('leakuser'), false)

  const clr = await call({ op: 'save', patch: {}, clearCredentials: ['proxy'] })
  assert.equal(clr.json.credentials.proxy.configured, false)
  assert.equal(clr.json.proxy.hasAuth, false)
  assert.equal(clr.text.includes('BRIDGE-PROXY-SECRET-9'), false)
  assert.equal(clr.text.includes('LEAKPASS'), false)
})

test('service 热更新代理配置：重建 transport 并关闭旧 ProxyAgent；dispose 关闭当前 agent', async () => {
  const fake = makeFakeUndici(() => resp(200, GP_JSON))
  const service = createService({
    dataDir: tempDir('dsh-pr-proxy-hot-'),
    endpoints: { googlePatents: { base: 'http://patents.example' } },
    log: () => {},
    transportOptions: {
      env: { HTTPS_PROXY: 'http://127.0.0.1:18100' },
      readSystemProxy: async () => null,
      loadUndici: async () => fake.mod,
    },
  })
  service.configStore.applyPatch({
    sources: { ...SOURCES_OFF, googlePatents: true },
    retryBaseMs: 5,
    timeoutMs: 3000,
    proxy: { mode: 'auto' },
  })
  const r1 = await service.search({ query: 'hot update one', sources: ['googlePatents'] })
  assert.equal(r1.sourceStatus.googlePatents.status, 'ok')
  assert.equal(r1.outboundAudit[0].via, 'proxy')
  assert.equal(r1.outboundAudit[0].proxyHost, '127.0.0.1:18100')
  assert.equal(fake.log.agents.length, 1)
  assert.equal(fake.log.fetches.length, 1)

  // Hot update to off -> old transport closed, next request goes direct via globalThis.fetch.
  await service.config({ action: 'set', patch: { proxy: { mode: 'off' } } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(fake.log.closed.length, 1, 'old ProxyAgent closed on proxy config change')
  const origFetch = globalThis.fetch
  const directCalls = []
  globalThis.fetch = async (url) => {
    directCalls.push(String(url))
    return resp(200, GP_JSON)
  }
  try {
    const r2 = await service.search({ query: 'hot update two', sources: ['googlePatents'] })
    assert.equal(r2.sourceStatus.googlePatents.status, 'ok')
    assert.equal(r2.outboundAudit[0].via, 'direct')
    const tc = await service.testConnection('googlePatents')
    assert.equal(tc.tested.googlePatents.status, 'ok')
    assert.equal(tc.tested.googlePatents.via, 'direct', 'testConnection uses the hot-updated direct transport')
    assert.equal(fake.log.fetches.length, 1)
  } finally {
    globalThis.fetch = origFetch
  }
  assert.equal(directCalls.length, 2)
  assert.equal(fake.log.fetches.length, 1, 'fake proxy fetch not used after switching off')

  // Hot update to manual proxy -> new agent created for new URI; dispose closes it.
  await service.config({ action: 'set', patch: { proxy: { mode: 'manual', url: 'http://127.0.0.1:18101' } } })
  const r3 = await service.search({ query: 'hot update three', sources: ['googlePatents'] })
  assert.equal(r3.sourceStatus.googlePatents.status, 'ok')
  assert.equal(fake.log.agents.at(-1).uri, 'http://127.0.0.1:18101')
  assert.equal(r3.outboundAudit[0].proxyHost, '127.0.0.1:18101')
  const closedBefore = fake.log.closed.length
  await service.dispose()
  assert.equal(fake.log.closed.length, closedBefore + 1, 'dispose closes the current ProxyAgent')
  const pub = await service.config({ action: 'get' })
  assert.equal(pub.proxy.mode, 'manual')
  assert.equal(pub.proxy.url, 'http://127.0.0.1:18101')
})

test('format/commands：配置/状态显示代理模式与路由；/patent test-proxy 与帮助；错误 note 附 errorCode/hint', async () => {
  const result = {
    config: {
      proxy: { mode: 'manual', url: 'http://127.0.0.1:10808', noProxy: 'localhost' },
      multiAgent: { enabled: true, maxAgents: 4, mode: 'bySource' },
      searchDepth: 'standard',
      privacyMode: 'auto',
      concurrency: 3,
      timeoutMs: 30000,
      rateLimitMs: 1200,
      maxCandidates: 30,
      detailTopN: 8,
    },
    sources: {},
    credentials: { proxy: { configured: true } },
    proxy: { mode: 'manual', url: 'http://127.0.0.1:10808', noProxy: 'localhost', hasAuth: true, resolved: { via: 'proxy', proxyHost: '127.0.0.1:10808', source: 'manual' } },
    paths: { reportsDir: 'R', dataDir: 'D' },
  }
  const cfgText = formatConfigText(result)
  assert.match(cfgText, /网络代理：模式=manual 地址=http:\/\/127\.0\.0\.1:10808/)
  assert.match(cfgText, /当前路由=proxy 127\.0\.0\.1:10808/)
  assert.match(cfgText, /代理凭据=已配置/)

  const withTested = formatConfigText({
    ...result,
    tested: {
      googlePatents: { status: 'error', requests: 1, errorCode: 'PROXY_UNREACHABLE', via: 'proxy', proxyHost: '127.0.0.1:10808', note: '网络错误', hint: '无法连接代理服务器' },
    },
  })
  assert.match(withTested, /\{PROXY_UNREACHABLE\}/)
  assert.match(withTested, /提示：无法连接代理服务器/)
  assert.match(withTested, /via proxy 127\.0\.0\.1:10808/)

  const stText = formatStatusText({ ...result, version: '0.1.2', reportCount: 0, reports: [] })
  assert.match(stText, /网络代理：/)
  assert.match(stText, /模式=manual/)

  const ptText = formatProxyTestText({ status: 'ok', httpStatus: 200, via: 'proxy', proxyHost: '127.0.0.1:10808', requests: 1, durationMs: 42, note: '经代理访问目标站点成功' })
  assert.match(ptText, /【代理测试】ok HTTP 200/)
  assert.match(ptText, /127\.0\.0\.1:10808/)
  assert.match(ptText, /请求 1 次/)

  const cmd = createPatentCommand({
    service: {
      config: async () => ({
        ok: true,
        proxyTest: { status: 'ok', httpStatus: 200, via: 'proxy', proxyHost: '127.0.0.1:10808', requests: 1, durationMs: 5, note: 'ok' },
      }),
    },
  })
  const out = await cmd.handler({ rawInput: 'test-proxy' })
  assert.equal(out.kind, 'success')
  assert.match(out.text, /【代理测试】ok/)
  const help = await cmd.handler({ rawInput: 'help' })
  assert.match(help.text, /test-proxy/)
})

test('client 设置页源码：网络代理卡片、测试代理按钮、只写代理凭据、footer 文案与 blocked 健康态', () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(src, /title: '网络代理'/)
  assert.match(src, /'测试代理'/)
  assert.match(src, /api\('testProxy'\)/)
  assert.match(src, /代理用户名/)
  assert.match(src, /代理密码/)
  assert.match(src, /proxy: Object.assign\(\{ mode: 'auto', url: '', noProxy: '' \}/)
  assert.match(src, /\['epoOps', 'uspto', 'openAlex', 'proxy'\]/)
  assert.match(src, /patch\.proxy|proxy: \{ mode: proxy\.mode/)
  assert.match(src, /blocked: \{ label: '上次被限流\/反爬', tone: C\.warn \}/)
  assert.match(src, /代理设置仅用本页保存的代理凭据\/系统代理地址，不读取其它密码/)
  assert.match(src, /title: '网络代理'[\s\S]{0,3000}new-password/)
  assert.equal(/localStorage|sessionStorage/.test(src), false, 'no credential persistence in browser storage')
})
