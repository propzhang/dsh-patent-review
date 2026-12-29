import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { startMock, makeService, tempDir } from './helpers/mock.mjs'
import { fixturePath } from './helpers/mock.mjs'
import { tokenize, createPatentCommand } from '../lib/commands.js'
import { createConnectionBridge, BRIDGE_PATH } from '../lib/bridge.js'
import { PROMPT_SECTION_TEXT, buildRoutingText, SKILL_CONTENT, SKILL_NAME } from '../lib/skill.js'
import { normalizeSeedHits } from '../lib/service.js'

const TXT = fixturePath('CN115832199B.txt')
const OFF = { webSearch: false, googlePatents: false, epoOps: false, uspto: false, openAlex: false, localCn: false }

test('config: validation, persistence, reset, credential write-only masking', async () => {
  const mock = await startMock()
  try {
    const { service, dataDir } = makeService({ mock, patch: { sources: OFF } })
    const store = service.configStore
    assert.equal(store.getConfig().searchDepth, 'standard')
    assert.throws(() => store.applyPatch({ searchDepth: 'turbo' }), /searchDepth/)
    assert.throws(() => store.applyPatch({ sources: { bogus: true } }), /未知搜索源/)
    assert.throws(() => store.applyPatch({ multiAgent: { maxAgents: 9 } }), /2–4/)
    assert.throws(() => store.applyPatch({ nope: 1 }), /未知配置项/)
    assert.throws(() => store.applyPatch({ concurrency: 0 }), /concurrency/)
    const next = store.applyPatch({ searchDepth: 'deep', multiAgent: { enabled: true, maxAgents: 3 }, sources: { epoOps: true }, concurrency: 2, timeoutMs: 15000, reportDir: '' })
    assert.equal(next.searchDepth, 'deep')
    assert.equal(next.multiAgent.maxAgents, 3)
    assert.equal(next.sources.epoOps, true)
    assert.ok(fs.existsSync(path.join(dataDir, 'config.json')))
    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'))
    assert.equal(onDisk.searchDepth, 'deep')
    // Credentials
    store.applyCredentialPatch({ epoOps: { consumerKey: 'SUPER-SECRET-CONSUMER-KEY', consumerSecret: 'SUPER-SECRET-CONSUMER-SECRET' }, uspto: { apiKey: 'SUPER-SECRET-USPTO' } })
    const pub = service.configStore.getPublicConfig()
    const pubJson = JSON.stringify(pub)
    assert.equal(pubJson.includes('SUPER-SECRET'), false, 'public config must never contain secret values')
    assert.equal(pub.credentials.epoOps.configured, true)
    assert.equal(pub.credentials.epoOps.fromFile, true)
    assert.equal(pub.sources.epoOps.configured, true)
    assert.equal(pub.sources.uspto.configured, true)
    assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'))).includes('SUPER-SECRET'), false, 'secrets never in config.json')
    assert.ok(fs.existsSync(path.join(dataDir, 'credentials.json')))
    // Partial credential update keeps other fields; empty string does not wipe.
    store.applyCredentialPatch({ epoOps: { consumerKey: '' } })
    assert.equal(store.getCredentials().epoOps.consumerKey, 'SUPER-SECRET-CONSUMER-KEY')
    // clearCredentials
    store.clearCredentials(['uspto'])
    assert.equal(service.configStore.getPublicConfig().credentials.uspto.configured, false)
    assert.equal(service.configStore.getPublicConfig().credentials.epoOps.configured, true)
    // Reset restores defaults, keeps credentials file
    const reset = store.resetConfig()
    assert.equal(reset.searchDepth, 'standard')
    assert.equal(reset.sources.googlePatents, true)
    assert.equal(reset.sources.epoOps, false)
    assert.equal(service.configStore.getPublicConfig().credentials.epoOps.configured, true)
    // env fallback
    const prevK = process.env.USPTO_API_KEY
    process.env.USPTO_API_KEY = 'ENV-USPTO-KEY'
    try {
      const c = service.configStore.getCredentials()
      assert.equal(c.uspto.configured, true)
      assert.equal(c.uspto.apiKey, 'ENV-USPTO-KEY')
    } finally {
      if (prevK === undefined) delete process.env.USPTO_API_KEY
      else process.env.USPTO_API_KEY = prevK
    }
  } finally {
    await mock.close()
  }
})

test('config test action: disabled sources make no requests; enabled missing web reports not_configured', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: OFF } })
    const r = await service.config({ action: 'test' })
    assert.equal(r.ok, true)
    for (const name of ['googlePatents', 'epoOps', 'uspto', 'openAlex', 'webSearch']) assert.equal(r.tested[name].status, 'disabled', name)
    assert.equal(r.tested.localCn.status, 'disabled')
    assert.equal(mock.total(), 0)
    // Enable googlePatents + webSearch (no web service) and test: googlePatents makes 1 light call, webSearch not_configured without HTTP.
    service.configStore.applyPatch({ sources: { googlePatents: true, webSearch: true } })
    const r2 = await service.config({ action: 'test', source: 'googlePatents' })
    assert.equal(r2.tested.googlePatents.status, 'ok')
    assert.equal(mock.counts.googlePatentsSearch, 1)
    const r3 = await service.config({ action: 'test', source: 'webSearch' })
    assert.equal(r3.tested.webSearch.status, 'not_configured')
    assert.equal(mock.total(), 1, 'webSearch unconfigured made no HTTP')
  } finally {
    await mock.close()
  }
})

test('settings bridge: state/save/health/unknown/invalid; secrets never echoed', async () => {
  const mock = await startMock()
  try {
    const { service, dataDir } = makeService({ mock, patch: { sources: OFF } })
    const bridge = createConnectionBridge({ service })
    const call = async (body, raw) => {
      const req = new Request('http://127.0.0.1/api/patent-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw !== undefined ? raw : JSON.stringify(body) })
      const res = await bridge.handleJson(req)
      const text = await res.text()
      return { status: res.status, json: JSON.parse(text), text }
    }
    assert.equal(bridge.paths[0], BRIDGE_PATH)
    const h = await call({ op: 'health' })
    assert.equal(h.status, 200)
    assert.equal(h.json.ok, true)
    assert.equal(h.json.version, '0.1.1')
    const st = await call({ op: 'state' })
    assert.equal(st.status, 200)
    assert.equal(st.json.ok, true)
    assert.equal(st.json.config.sources.googlePatents, false)
    // Save config + credentials
    const save = await call({
      op: 'save',
      patch: { searchDepth: 'deep', sources: { googlePatents: true, openAlex: true, webSearch: false, epoOps: true, uspto: false, localCn: false }, multiAgent: { enabled: true, maxAgents: 2, mode: 'bySource' }, concurrency: 2, timeoutMs: 15000, rateLimitMs: 1000, maxCandidates: 25, detailTopN: 5, reportDir: '' },
      credentials: { epoOps: { consumerKey: 'BRIDGE-SECRET-K1', consumerSecret: 'BRIDGE-SECRET-K2' }, uspto: { apiKey: 'BRIDGE-SECRET-U1' } },
    })
    assert.equal(save.status, 200)
    assert.equal(save.json.config.searchDepth, 'deep')
    assert.equal(save.json.config.sources.googlePatents, true)
    assert.equal(save.json.config.multiAgent.maxAgents, 2)
    assert.equal(save.json.credentials.epoOps.configured, true)
    assert.equal(save.json.credentials.uspto.configured, true)
    assert.equal(save.text.includes('BRIDGE-SECRET'), false, 'bridge response must not echo credentials')
    assert.equal(JSON.stringify(save.json).includes('BRIDGE-SECRET'), false)
    // Read config back with fresh service (same dataDir) -> same values, still masked, Host search sees same config.
    const { service: fresh } = makeService({ mock, dataDir, patch: null })
    const bridge2 = createConnectionBridge({ service: fresh })
    const req = new Request('http://x/api/patent-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'state' }) })
    const st2 = await (await bridge2.handleJson(req)).json()
    assert.equal(st2.config.searchDepth, 'deep')
    assert.equal(st2.sources.epoOps.enabled, true)
    assert.equal(st2.sources.epoOps.configured, true)
    assert.equal(JSON.stringify(st2).includes('BRIDGE-SECRET'), false)
    // clear credentials via bridge
    const clr = await call({ op: 'save', patch: {}, clearCredentials: ['uspto'] })
    assert.equal(clr.json.credentials.uspto.configured, false)
    assert.equal(clr.json.credentials.epoOps.configured, true)
    // reset config (credentials remain)
    const rst = await call({ op: 'reset' })
    assert.equal(rst.json.config.searchDepth, 'standard')
    assert.equal(rst.json.credentials.epoOps.configured, true)
    // unknown op / bad JSON / validation error
    const unk = await call({ op: 'bogus' })
    assert.equal(unk.status, 404)
    assert.equal(unk.json.ok, false)
    const badJson = await call(null, '{not json')
    assert.equal(badJson.status, 400)
    const badCfg = await call({ op: 'save', patch: { searchDepth: 'invalid' } })
    assert.equal(badCfg.status, 400)
    assert.equal(badCfg.json.ok, false)
  } finally {
    await mock.close()
  }
})

test('bridge test op reports tested sources and updates source health without secrets', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: { ...OFF, googlePatents: true } } })
    const bridge = createConnectionBridge({ service })
    const req = new Request('http://x/api/patent-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'test', source: 'googlePatents' }) })
    const json = await (await bridge.handleJson(req)).json()
    assert.equal(json.ok, true)
    assert.equal(json.tested.googlePatents.status, 'ok')
    assert.ok(json.sourceHealth.googlePatents.at)
    assert.equal(json.sourceHealth.googlePatents.status, 'ok')
    assert.equal(mock.counts.googlePatentsSearch, 1)
  } finally {
    await mock.close()
  }
})

test('command: tokenize, help, status, review --offline (zero HTTP), attachment path resolution, errors', async () => {
  assert.deepEqual(tokenize('review "C:\\a b\\x.pdf" --offline --cutoff 2021-11-25'), ['review', 'C:\\a b\\x.pdf', '--offline', '--cutoff', '2021-11-25'])
  assert.deepEqual(tokenize("review 'a b' --out 'C:\\x y'"), ['review', 'a b', '--out', 'C:\\x y'])
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: { ...OFF, googlePatents: true, openAlex: true } } })
    const cmd = createPatentCommand({ service, attachments: { fileHostPath: (ref) => (ref && ref.name === 'attached.txt' ? TXT : undefined) } })
    assert.equal(cmd.name, 'patent')
    assert.equal(cmd.input.attachments, true)
    const help = await cmd.handler({ rawInput: 'help' })
    assert.equal(help.kind, 'success')
    assert.match(help.text, /\/patent review/)
    const status = await cmd.handler({ rawInput: 'status' })
    assert.equal(status.kind, 'success')
    assert.match(status.text, /专利审查插件状态/)
    const missing = await cmd.handler({ rawInput: 'review --offline' })
    assert.equal(missing.kind, 'error')
    assert.match(missing.text, /缺少专利文件路径/)
    const unknown = await cmd.handler({ rawInput: 'frobnicate' })
    assert.equal(unknown.kind, 'error')
    // Review through the command in strict offline mode: zero network.
    const review = await cmd.handler({ rawInput: `review "${TXT}" --offline` })
    assert.equal(review.kind, 'success', review.text)
    assert.match(review.text, /隐私=strict/)
    assert.match(review.text, /外呼请求=0/)
    assert.match(review.text, /报告目录：/)
    assert.match(review.text, /不构成法律结论/)
    assert.equal(mock.total(), 0, 'command --offline makes zero HTTP')
    // Attachment fallback when no path is given.
    const viaAttachment = await cmd.handler({ rawInput: 'review --offline', attachments: [{ type: 'file', attachment: { attachmentId: 'att-1', name: 'attached.txt', bytes: 3000 } }] })
    assert.equal(viaAttachment.kind, 'success', viaAttachment.text)
    assert.equal(mock.total(), 0)
    // Bad cutoff format / unknown option
    const badCut = await cmd.handler({ rawInput: `review "${TXT}" --cutoff 2021/11/25` })
    assert.equal(badCut.kind, 'error')
    assert.match(badCut.text, /YYYY-MM-DD/)
    const badFlag = await cmd.handler({ rawInput: `review "${TXT}" --nope` })
    assert.equal(badFlag.kind, 'error')
    // runs + report export through command
    const runs = await cmd.handler({ rawInput: 'runs 5' })
    assert.equal(runs.kind, 'success')
    assert.match(runs.text, /报告列表/)
    const reports = await service.report({ action: 'list' })
    const runId = reports.entries[0].runId
    const exp = await cmd.handler({ rawInput: `report ${runId} md --out "${tempDir('dsh-patent-cmd-')}"` })
    assert.equal(exp.kind, 'success', exp.text)
    assert.match(exp.text, /报告导出/)
    const cfg = await cmd.handler({ rawInput: 'config' })
    assert.equal(cfg.kind, 'success')
    assert.match(cfg.text, /专利审查配置/)
  } finally {
    await mock.close()
  }
})

test('skill + routing prompt: privacy, multi-agent protocol, offline command and disclaimer are present', () => {
  assert.equal(SKILL_NAME, 'patent-review')
  assert.ok(PROMPT_SECTION_TEXT.length >= 200 && PROMPT_SECTION_TEXT.length <= 420, `prompt length ${PROMPT_SECTION_TEXT.length}`)
  assert.match(PROMPT_SECTION_TEXT, /patent_review|patent_parse/)
  assert.match(PROMPT_SECTION_TEXT, /strict/)
  assert.match(PROMPT_SECTION_TEXT, /cutoff/)
  assert.match(PROMPT_SECTION_TEXT, /2–4 个子智能体/)
  assert.match(PROMPT_SECTION_TEXT, /不构成法律结论/)
  assert.match(PROMPT_SECTION_TEXT, /A26\.3\/A26\.4/)
  for (const needle of ['seed_hits', 'bySource', 'googlePatents', 'webSearch', 'openAlex', 'epoOps', '不派孙', '只做一路', '多子智能体', 'PRIVACY', 'strict', '/patent review', 'A22.2', 'A22.3', 'A26.3', 'A26.4', '不构成法律结论', '未核验', '不编造']) {
    assert.ok(SKILL_CONTENT.includes(needle), `skill missing: ${needle}`)
  }
  const routing = buildRoutingText({ sources: { webSearch: true, googlePatents: true, epoOps: false, uspto: false, openAlex: true, localCn: false }, multiAgent: { enabled: true, maxAgents: 4, mode: 'bySource' }, searchDepth: 'standard' })
  assert.match(routing, /多子智能体并行=开（最多 4 个，bySource）/)
  assert.match(routing, /已启用源=官方 web_search、Google Patents、OpenAlex/)
  assert.match(routing, /检索深度=standard/)
})

test('normalizeSeedHits accepts JSON string / array / {seed_hits} and rejects bad input', () => {
  assert.deepEqual(normalizeSeedHits(''), [])
  assert.equal(normalizeSeedHits('[{"publicationNumber":"CN110123456A"}]')[0].source, 'seed')
  assert.equal(normalizeSeedHits({ seed_hits: [{ publicationNumber: 'CN110123456A' }] }).length, 1)
  assert.equal(normalizeSeedHits([{ publicationNumber: 'CN110123456A', source: 'googlePatents' }])[0].source, 'googlePatents')
  assert.throws(() => normalizeSeedHits('not json'), /seed_hits 不是合法 JSON/)
  assert.throws(() => normalizeSeedHits('{}'), /seed_hits 必须是数组/)
})

test('client module: factory returns settings.section registration and page component (stub, not GUI)', async () => {
  let captured
  const prevWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
  try {
    await import('../client.js?test=1')
    assert.ok(captured, 'window.__ModuleLoader__.load called')
    assert.equal(captured.id, '@local/dsh-patent-review')
    const fakeReact = { createElement: (...args) => ({ args }), useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (f) => f }
    const mod = captured.factory((id) => (id === 'react' ? fakeReact : {}))
    assert.deepEqual(mod.inject, ['slots'])
    assert.equal(typeof mod.apply, 'function')
    let registered
    let slotName
    const ctx = {
      slots: {
        inject(name, cb) { slotName = name; return cb() },
        register(entry, component) { registered = { entry, component }; return () => {} },
      },
    }
    mod.apply(ctx)
    assert.equal(slotName, 'settings.section')
    assert.equal(registered.entry.name, 'settings.section')
    assert.equal(registered.entry.id, 'patent-review')
    assert.equal(registered.entry.order, 60)
    assert.equal(registered.entry.label(), '专利审查设置')
    assert.equal(typeof registered.component, 'function')
    assert.equal(typeof registered.component.name, 'string')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('package manifest: zero runtime deps, client export, dsh manifest, engines', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-patent-review')
  assert.equal(pkg.version, '0.1.1')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'], './lib/index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.equal(pkg.dependencies, undefined, 'zero npm dependencies (no schemastery/cosmokit needed)')
  assert.match(pkg.engines.dsh, /\^0\.4\.0-rc\.1/)
})
