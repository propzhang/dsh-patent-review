import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { apply } from '../lib/index.js'
import { createService } from '../lib/service.js'
import { startMock, makeService, tempDir, fixturePath } from './helpers/mock.mjs'

const TXT = fixturePath('CN115832199B.txt')

function makeCtx(extra = {}) {
  const logLines = []
  const registered = { tools: [], commands: [], skills: [], prompts: [], bridges: [] }
  const services = {
    tools: { register: (t) => registered.tools.push(t) },
    commands: { register: (c) => registered.commands.push(c) },
    skills: { register: (s) => registered.skills.push(s) },
    systemPrompt: { section: (s) => registered.prompts.push(s) },
    connection: {
      fetch: {
        register: (entry) => {
          registered.bridges.push(entry)
          return () => {}
        },
      },
    },
    ...extra,
  }
  const ctx = {
    get: (name) => services[name],
    tools: services.tools,
    effect: (fn) => fn(),
    logger: { info: (m) => logLines.push(m), warn: (m) => logLines.push(m), error: (m) => logLines.push(m), debug: (m) => logLines.push(m) },
  }
  return { ctx, registered, logLines }
}

test('plugin apply(): 注册 8 工具 + /patent 命令 + skill + 系统提示段 + /api/patent-review 桥；桥不泄露凭据', async () => {
  const dataDir = tempDir('dsh-pr-apply-')
  const { ctx, registered, logLines } = makeCtx()
  const plugin = apply(ctx, { dataDir, reportDir: '' })
  assert.ok(plugin && plugin.service && plugin.bridge)

  assert.deepEqual(registered.tools.map((t) => t.name).sort(), [
    'patent_compare',
    'patent_config',
    'patent_expand',
    'patent_get',
    'patent_parse',
    'patent_report',
    'patent_review',
    'patent_search',
  ])
  for (const t of registered.tools) {
    assert.equal(t.host, 'independent')
    assert.equal(typeof t.execute, 'function')
    assert.equal(typeof t.description, 'string')
    assert.ok(t.description.length > 20)
    assert.equal(t.output.schema.properties.ok.type, 'boolean')
  }
  assert.equal(registered.commands.length, 1)
  assert.equal(registered.commands[0].name, 'patent')
  assert.equal(registered.skills.length, 1)
  assert.equal(registered.skills[0].name, 'patent-review')
  assert.match(registered.skills[0].content, /seed_hits/)
  assert.equal(registered.prompts.length, 1)
  assert.equal(registered.prompts[0].name, 'patent-review:routing')
  assert.equal(registered.prompts[0].order, 275)
  const routingText = registered.prompts[0].text()
  assert.match(routingText, /多子智能体并行=开/)
  assert.match(routingText, /已启用源=/)
  assert.match(routingText, /patent_parse|patent_review/)
  assert.match(routingText, /cutoff/)
  assert.match(routingText, /strict/)

  // bridge: same-origin POST /api/patent-review
  assert.equal(registered.bridges.length, 1)
  assert.equal(registered.bridges[0].path, '/api/patent-review')
  assert.deepEqual(registered.bridges[0].methods, ['POST'])
  assert.equal(registered.bridges[0].requestBody, 'buffered')
  const call = async (body) => {
    const req = new Request('http://127.0.0.1/api/patent-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const res = await registered.bridges[0].fetch(req)
    const text = await res.text()
    return { status: res.status, json: JSON.parse(text), text }
  }
  const health = await call({ op: 'health' })
  assert.equal(health.status, 200)
  assert.equal(health.json.ok, true)
  assert.equal(health.json.version, '0.1.2')
  const save = await call({ op: 'save', patch: { searchDepth: 'fast' }, credentials: { uspto: { apiKey: 'APPLY-TOP-SECRET-KEY' } } })
  assert.equal(save.status, 200)
  assert.equal(save.json.config.searchDepth, 'fast')
  assert.equal(save.text.includes('APPLY-TOP-SECRET-KEY'), false, 'bridge 响应不得回显凭据')
  const state = await call({ op: 'state' })
  assert.equal(state.json.credentials.uspto.configured, true)
  assert.equal(state.text.includes('APPLY-TOP-SECRET-KEY'), false)
  assert.equal(logLines.join('\n').includes('APPLY-TOP-SECRET-KEY'), false, '日志不得包含凭据')
  // tools share the same service/config
  const cfgTool = registered.tools.find((t) => t.name === 'patent_config')
  const out = await cfgTool.execute({ action: 'get' })
  assert.equal(out.ok, true)
  assert.match(out.text, /检索深度：fast/)
  assert.equal(out.text.includes('APPLY-TOP-SECRET-KEY'), false)
})

test('plugin apply(): 可选项缺失时仅注册工具，不抛错', () => {
  const dataDir = tempDir('dsh-pr-apply-min-')
  const tools = []
  const ctx = { get: () => undefined, tools: { register: (t) => tools.push(t) }, effect: (fn) => fn() }
  // index.js 通过 ctx.get() 取服务；此处模拟只有 tools 服务的最小 Host。
  ctx.get = (name) => (name === 'tools' ? ctx.tools : undefined)
  const plugin = apply(ctx, { dataDir })
  assert.equal(tools.length, 8)
  assert.ok(plugin.service)
  assert.equal(plugin.bridge.paths[0], '/api/patent-review')
})

test('review 缺 cutoff：直接拦截返回 needsInput，不默认今天、不发请求、不写报告', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: true, localCn: false } } })
  const text = '公开号：CN115832199B\n公开日：2023-01-10\n权利要求书\n1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层。'
  const r = await service.review({ text })
  assert.ok(r.needsInput.some((x) => /cutoff/.test(x)))
  assert.equal(r.reportDir, null)
  assert.equal(r.cutoff.missing, true)
  assert.equal(r.cutoff.date, undefined)
  assert.equal(mock.total(), 0, '缺 cutoff 不得发起任何检索')
  assert.match(r.summaryText, /不会默认使用今天/)
  assert.match(r.summaryText, /不构成法律结论/)
  // 显式 cutoff_date 后可继续（published text, standard, mock）
  const ok = await service.review({ text, cutoff_date: '2021-11-25', sources: ['googlePatents'] })
  assert.equal(ok.needsInput.length, 0)
  assert.equal(ok.cutoff.date, '2021-11-25')
  assert.equal(ok.cutoff.source, 'user')
  assert.ok(mock.total() > 0)
})

test('review 抵触申请待确认（公开日≥cutoff 缺申请日）：单列 conflictUnknown，不并入现有技术，报告 B.1.1', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: false, localCn: false } } })
  const claim = '1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为2μm至8μm；所述活性物质层的单侧厚度为40μm至90μm。'
  const seeds = [
    { publicationNumber: 'CN110123456A', title: 'D1', publicationDate: '2019-08-13', applicationDate: '2019-08-13', source: 'seed', claims: [{ no: 1, text: claim }] },
    { publicationNumber: 'CN113444555A', title: '真抵触申请', publicationDate: '2023-01-01', applicationDate: '2022-06-01', source: 'seed' },
    { publicationNumber: 'CN119999999A', title: '缺申请日的晚公开', publicationDate: '2023-01-01', source: 'seed' },
    { publicationNumber: 'CN114555666A', title: '公开日在 cutoff 后且申请日也在后', publicationDate: '2022-03-01', applicationDate: '2021-12-01', source: 'seed' },
    { publicationNumber: 'CN118888888A', title: '仅公开年', publicationDate: '2020', source: 'seed' },
  ]
  const r = await service.review({ file_path: TXT, offline: true, seed_hits: seeds })
  assert.equal(mock.total(), 0)
  assert.equal(r.privacy.mode, 'strict')
  assert.deepEqual(r.candidates.map((c) => c.publicationNumber), ['CN110123456A'])
  assert.deepEqual(r.conflictApplications.map((c) => c.publicationNumber), ['CN113444555A'])
  assert.deepEqual(r.conflictUnknown.map((c) => c.publicationNumber), ['CN119999999A'])
  assert.equal(r.conflictUnknown[0].adviceLabel, '抵触申请待确认（缺申请日）')
  assert.ok(!r.candidates.some((c) => c.publicationNumber === 'CN119999999A'))
  assert.ok(r.excluded.some((c) => c.publicationNumber === 'CN114555666A'))
  assert.ok(r.undated.some((c) => c.publicationNumber === 'CN118888888A'))
  assert.equal(r.manifest.counts.conflictApplications, 1)
  assert.equal(r.manifest.counts.conflictUnknown, 1)
  assert.equal(r.manifest.counts.undated, 1)
  const md = fs.readFileSync(r.reportPath, 'utf8')
  assert.ok(md.includes('### B.1.1 抵触申请待确认'))
  assert.ok(md.includes('CN119999999A'))
  assert.ok(md.includes('无法判断是否构成抵触申请'))
  assert.ok(md.includes('CN113444555A'))
  const cand = JSON.parse(fs.readFileSync(path.join(r.reportDir, 'candidates.json'), 'utf8'))
  assert.equal(cand.conflictApplications.length, 1)
  assert.equal(cand.conflictUnknown.length, 1)
  assert.match(r.summaryText, /抵触申请待确认/)
})

test('client settings page: 加载态与已加载态均可渲染（stub React，非真实 GUI）', async () => {
  let captured
  const prevWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
  try {
    await import('../client.js?render=1')
    assert.ok(captured)
    const dataDir = tempDir('dsh-pr-client-')
    const svc = createService({ dataDir, log: () => {} })
  const state = { ok: true, action: 'state', version: '0.1.2', ...svc.configStore.getPublicConfig() }
    const form = JSON.parse(JSON.stringify(state.config))
    const collect = (node, out = []) => {
      if (node === null || node === undefined || node === false) return out
      if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
      if (Array.isArray(node)) { for (const n of node) collect(n, out); return out }
      if (typeof node === 'object') {
        if (node.children) collect(node.children, out)
        if (node.props?.children) collect(node.props.children, out)
      }
      return out
    }
    let mode = 'loading'
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: (initial) => {
        if (mode === 'loading') return [initial, () => {}]
        const seq = [state, form, { epoOps: { consumerKey: '', consumerSecret: '' }, uspto: { apiKey: '' }, openAlex: { apiKey: '' }, proxy: { username: '', password: '' } }, '', '', null, false, null, '']
        return [seq[fakeReact._i++], () => {}]
      },
      useEffect: () => {},
      useCallback: (f) => f,
      _i: 0,
    }
    const mod = captured.factory((id) => (id === 'react' ? fakeReact : {}))
    let registered
    mod.apply({
      slots: {
        inject(name, cb) { return cb() },
        register(entry, component) { registered = { entry, component }; return () => {} },
      },
    })
    assert.ok(registered)
    const loadingTree = registered.component()
    const loadingText = JSON.stringify(loadingTree)
    assert.match(loadingText, /正在读取专利审查设置/)
    // Loaded page（子组件函数在此 stub 中不会真正执行，故对整棵树做 JSON 检查，含 Card/SourceRow 的 props.title 等）
    mode = 'loaded'
    fakeReact._i = 0
    const pageTree = registered.component()
    const pageText = JSON.stringify(pageTree)
    assert.match(pageText, /专利审查助手设置/)
    assert.match(pageText, /搜索源/)
    assert.match(pageText, /Google Patents/)
    assert.match(pageText, /多子智能体并行/)
    assert.match(pageText, /检索与隐私/)
    assert.match(pageText, /保存/)
    assert.match(pageText, /凭据只写不回显|不回显/)
    // 源码级检查：客户端只走同源桥，不内嵌密钥
    const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(src, /\/api\/patent-review/)
    assert.match(src, /settings\.section/)
    assert.ok(!/epoOps\.consumerKey\s*[:=]\s*['"][^'"]+['"]/.test(src), '源码不应硬编码凭据')
    assert.ok(!src.includes('sk-'), '源码不应含 API key')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})
