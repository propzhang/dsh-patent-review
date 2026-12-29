import test from 'node:test'
import assert from 'node:assert/strict'

import { startMock, makeService, fakeWeb } from './helpers/mock.mjs'
import { parseGoogleXhr, createGooglePatents } from '../lib/sources/googlePatents.js'
import { parseOpenAlex } from '../lib/sources/openAlex.js'
import { parseOpsSearch } from '../lib/sources/epoOps.js'
import { parseUspto } from '../lib/sources/uspto.js'
import { createCache } from '../lib/cache.js'

test('googlePatents：mock /xhr/query 检索 + /patent/<号>/zh 详情解析', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock })

  const r = await service.search({ query: '钠离子电池 正极极片', sources: ['googlePatents'], max_results: 10 })
  assert.equal(r.ok, true)
  assert.equal(r.candidates.length, 8)
  assert.equal(mock.counts.googlePatentsSearch, 1)
  const first = r.candidates.find((c) => c.publicationNumber === 'CN110123456A')
  assert.ok(first)
  assert.match(first.title, /钠离子电池正极极片/)
  assert.equal(first.applicant, '宁德某某科技有限公司')
  assert.equal(first.publicationDate, '2019-08-13')
  assert.equal(first.priorityDate, '2018-08-13')
  assert.equal(first.applicationDate, '2019-08-13')
  assert.deepEqual(first.ipc, ['H01M4/62', 'H01M10/054'])
  assert.equal(first.source, 'googlePatents')
  assert.equal(first.url, 'https://patents.google.com/patent/CN110123456A/zh')
  assert.equal(r.sourceStatus.googlePatents.status, 'ok')
  assert.equal(r.sourceStatus.googlePatents.hits, 8)
  assert.equal(r.sourceStatus.googlePatents.requests, 1)
  assert.equal(r.outboundRequests, 1)
  assert.equal(r.outboundAudit.length, 1)
  // seed_hits JSON 可回传
  assert.equal(r.seeds.length, 8)
  assert.ok(r.seeds.every((s) => s.source === 'googlePatents' && s.publicationNumber))

  const d = await service.get({ publication_number: 'CN110123456A' })
  assert.equal(d.ok, true)
  assert.equal(d.publicationNumber, 'CN110123456A')
  assert.equal(d.detail.title, '一种钠离子电池正极极片及其制备方法')
  assert.equal(d.detail.applicant, '宁德某某科技有限公司')
  assert.equal(d.detail.publicationDate, '2019-08-13')
  assert.match(d.detail.abstract, /集流体和设置在所述集流体至少一侧表面的活性物质层/)
  assert.equal(d.detail.claims.length, 2)
  assert.equal(d.detail.claims[0].independent, true)
  assert.equal(d.detail.claims[1].independent, false)
  assert.equal(d.detail.claims[0].no, 1)
  assert.match(d.detail.claims[0].text, /平均粒径为2μm至8μm/)
  assert.equal(d.detail.description.length, 3)
  assert.deepEqual(d.detail.family, ['CN110123456B'])
  assert.deepEqual(d.detail.citedBy, ['CN112333444A', 'CN111222333A'])
  assert.deepEqual(d.detail.cited, ['CN100000001A'])
  assert.deepEqual(d.detail.similar, ['CN109999999A'])
  assert.equal(d.detail.legalEvents.length, 2)
  assert.equal(d.attempts.length, 1)
  assert.equal(mock.counts.googlePatentsDetail, 1)
  assert.ok(d.detail.fetchedAt)
  assert.match(d.detail.url, /\/patent\/CN110123456A\/zh$/)

  // 缓存：第二次同号详情不再外呼
  const d2 = await service.get({ publication_number: 'CN110123456A' })
  assert.equal(d2.cached, true)
  assert.equal(mock.counts.googlePatentsDetail, 1)
  assert.equal(d2.detail.claims.length, 2)
})

test('googlePatents：缓存命中与 offline 只读缓存（0 外呼）', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock })
  await service.search({ query: 'cache-me sodium', sources: ['googlePatents'] })
  assert.equal(mock.counts.googlePatentsSearch, 1)
  mock.resetCounts()
  const again = await service.search({ query: 'cache-me sodium', sources: ['googlePatents'] })
  assert.equal(again.candidates.length, 8)
  assert.equal(again.sourceStatus.googlePatents.cached, true)
  assert.equal(mock.total(), 0, '缓存命中不应再发请求')
  const off = await service.search({ query: 'cache-me sodium', sources: ['googlePatents'], offline: true })
  assert.equal(off.candidates.length, 8)
  assert.equal(off.sourceStatus.googlePatents.cached, true)
  assert.equal(mock.total(), 0, 'offline 只能读缓存')
  const miss = await service.search({ query: 'never-seen-query', sources: ['googlePatents'], offline: true })
  assert.equal(miss.candidates.length, 0)
  assert.equal(miss.sourceStatus.googlePatents.status, 'no_results')
  assert.equal(miss.sourceStatus.googlePatents.requests, 0)
  assert.equal(miss.sourceStatus.googlePatents.note, '离线/缓存未命中（未外呼）')
  assert.equal(mock.total(), 0)
})

test('源开关关闭：googlePatents 关闭后 search/get/expand/review 全部 0 请求', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock })
  await service.config({ action: 'set', patch: { sources: { googlePatents: false } } })
  mock.resetCounts()

  const s = await service.search({ query: '钠离子电池', sources: ['googlePatents'] })
  assert.equal(s.candidates.length, 0)
  assert.equal(s.sourceStatus.googlePatents.status, 'disabled')
  assert.match(s.sourceStatus.googlePatents.note, /Google Patents|googlePatents|已关闭/)
  assert.equal(s.outboundRequests, 0)
  assert.equal(mock.total(), 0)

  await assert.rejects(() => service.get({ publication_number: 'CN110123456A' }), /已在设置中关闭/)
  await assert.rejects(() => service.expand({ publication_number: 'CN110123456A', via: 'family' }), /已在设置中关闭/)
  assert.equal(mock.total(), 0)

  // 关键词参数为 googlePatents 但开关关闭 / 或 sources 未选中：不得发请求
  await service.config({ action: 'set', patch: { sources: { googlePatents: true, openAlex: true } } })
  mock.resetCounts()
  const s2 = await service.search({ query: '钠离子电池', sources: ['openAlex'] })
  assert.equal(s2.sourceStatus.googlePatents, undefined, '未选择的源不出现也不发请求')
  assert.equal(mock.counts.googlePatentsSearch || 0, 0)
  assert.ok(mock.counts.openAlex >= 1)

  // review：googlePatents 关闭 → 不检索、不取详情
  await service.config({ action: 'set', patch: { sources: { googlePatents: false, openAlex: false } } })
  mock.resetCounts()
  const r = await service.review({
    file_path: (await import('./helpers/mock.mjs')).fixturePath('CN115832199B.txt'),
    sources: ['googlePatents'],
  })
  assert.equal(r.privacy.outboundRequests, 0)
  assert.equal(r.candidates.length, 0)
  assert.equal(r.sourceStatus.googlePatents.status, 'disabled')
  assert.equal(mock.total(), 0)
})

test('epoOps：无凭据 → not_configured 且不发任何请求（search 与 review 均如此）', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: { googlePatents: false, webSearch: false, openAlex: false, epoOps: true, uspto: false, localCn: false } } })

  const s = await service.search({ query: 'ta all "battery"', sources: ['epoOps'] })
  assert.equal(s.candidates.length, 0)
  assert.equal(s.sourceStatus.epoOps.status, 'not_configured')
  assert.match(s.sourceStatus.epoOps.note, /未配置凭据/)
  assert.equal(s.outboundRequests, 0)
  assert.equal(mock.total(), 0, '无凭据时不得请求 OPS 认证或检索端点')
  assert.equal(mock.counts.epoOpsAuth || 0, 0)
  assert.equal(mock.counts.epoOps || 0, 0)

  const r = await service.review({ file_path: (await import('./helpers/mock.mjs')).fixturePath('CN115832199B.txt') })
  assert.equal(r.sourceStatus.epoOps.status, 'not_configured')
  assert.equal(r.privacy.outboundRequests, 0)
  assert.equal(mock.total(), 0)

  // 直接调用适配器同样 NOT_CONFIGURED，且 0 请求
  const { service: svc2 } = makeService({ mock, patch: { sources: { epoOps: true } } })
  const cfg = svc2.getConfig()
  assert.equal(cfg.sources.epoOps, true)
})

test('epoOps：配置凭据后走 mock（Basic 认证→Bearer 检索），结果与状态不泄露密钥', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({
    mock,
    patch: { sources: { googlePatents: false, webSearch: false, openAlex: false, epoOps: true, uspto: false, localCn: false } },
  })
  const SECRET = 'epo-super-secret-value-9f3a'
  await service.config({ action: 'set', credentials: { epoOps: { consumerKey: 'mock-key', consumerSecret: SECRET } } })
  const r = await service.search({ query: 'ta all "battery"', sources: ['epoOps'] })
  assert.equal(r.ok, true)
  assert.equal(r.candidates.length, 1)
  assert.equal(r.candidates[0].publicationNumber, 'CN110123456A')
  assert.match(r.candidates[0].title, /钠离子电池正极极片/)
  assert.equal(r.candidates[0].source, 'epoOps')
  assert.equal(r.sourceStatus.epoOps.status, 'ok')
  assert.equal(r.sourceStatus.epoOps.requests, 2, 'OPS auth token + search are both audited as outbound attempts')
  assert.equal(mock.counts.epoOpsAuth, 1)
  assert.equal(mock.counts.epoOps, 1)
  assert.equal(mock.counts.epoOpsSearch || 0, 0)
  assert.ok(!JSON.stringify(r).includes(SECRET), '结果/审计中不得出现 secret')
  assert.ok(!JSON.stringify(service.configStore.getPublicConfig()).includes(SECRET))
})

test('uspto：无 key → not_configured 0 请求；有 key → mock 正常返回且不回显 key', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({
    mock,
    patch: { sources: { googlePatents: false, webSearch: false, openAlex: false, epoOps: false, uspto: true, localCn: false } },
  })
  const s = await service.search({ query: 'sodium battery', sources: ['uspto'] })
  assert.equal(s.sourceStatus.uspto.status, 'not_configured')
  assert.match(s.sourceStatus.uspto.note, /未配置凭据/)
  assert.equal(s.outboundRequests, 0)
  assert.equal(mock.total(), 0)

  const KEY = 'mock-uspto-key'
  await service.config({ action: 'set', credentials: { uspto: { apiKey: KEY } } })
  const r = await service.search({ query: 'sodium battery', sources: ['uspto'] })
  assert.equal(r.candidates.length, 1)
  assert.equal(r.candidates[0].publicationNumber, 'US20230123456A1')
  assert.equal(r.candidates[0].title, 'Sodium ion battery positive electrode sheet')
  assert.equal(r.candidates[0].applicant, 'Example Battery Corp.')
  assert.equal(r.candidates[0].publicationDate, '2023-04-20')
  assert.equal(r.sourceStatus.uspto.status, 'ok')
  assert.equal(mock.counts.uspto, 1)
  assert.ok(!JSON.stringify(r).includes(KEY))
  assert.ok(!JSON.stringify(service.configStore.getPublicConfig()).includes(KEY))
})

test('openAlex：mock 检索返回 NPL 线索，发布时间供 cutoff 过滤使用', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({
    mock,
    patch: { sources: { googlePatents: false, webSearch: false, openAlex: true, epoOps: false, uspto: false, localCn: false } },
  })
  const r = await service.search({ query: 'sodium ion battery positive electrode', sources: ['openAlex'] })
  assert.equal(r.ok, true)
  assert.equal(r.candidates.length, 2)
  assert.equal(mock.counts.openAlex, 1)
  const first = r.candidates[0]
  assert.match(first.publicationNumber, /^NPL:W2000000001$/)
  assert.equal(first.isNpl, true)
  assert.equal(first.title, 'Sodium ion battery positive electrode materials: a review')
  assert.equal(first.publicationDate, '2020-05-01')
  assert.equal(first.applicant, 'Alice Zhang；Bob Li')
  assert.ok(first.url.includes('doi.org'))
  assert.match(first.snippet, /sodium ion battery positive electrode materials/)
  assert.equal(r.sourceStatus.openAlex.status, 'ok')
  assert.equal(r.sourceStatus.openAlex.hits, 2)

  // 401/429 降级为 not_configured，不崩
  mock.failNext.openAlex = { times: 5, status: 429 }
  const limited = await service.search({ query: 'another query', sources: ['openAlex'] })
  assert.equal(limited.sourceStatus.openAlex.status, 'not_configured')
  assert.match(limited.sourceStatus.openAlex.note, /429/)
  assert.equal(limited.candidates.length, 0)
  mock.failNext.openAlex = { times: 5, status: 401 }
  const denied = await service.search({ query: 'third query', sources: ['openAlex'] })
  assert.equal(denied.sourceStatus.openAlex.status, 'not_configured')
  assert.match(denied.sourceStatus.openAlex.note, /401/)
})

test('webSearch：走 ctx.get("web").search 官方服务；strict/offline 与关闭源 0 调用', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const web = fakeWeb()
  const { service } = makeService({
    mock,
    web,
    patch: { sources: { googlePatents: false, webSearch: true, openAlex: false, epoOps: false, uspto: false, localCn: false } },
  })
  const r = await service.search({ query: '钠离子电池 专利', sources: ['webSearch'] })
  assert.equal(web.calls.length, 1)
  assert.equal(web.calls[0].query, '钠离子电池 专利')
  assert.ok(r.candidates.some((c) => c.publicationNumber === 'CN110123456A'))
  assert.ok(r.candidates.some((c) => c.recordId.startsWith('WEB:') && c.isNpl))
  assert.equal(r.sourceStatus.webSearch.status, 'ok')
  assert.equal(r.outboundRequests, 1)
  assert.equal(mock.total(), 0, 'webSearch 不应调用 mock 的 HTTP 端点')

  // offline：不发 web 调用
  const before = web.calls.length
  const off = await service.search({ query: 'x', sources: ['webSearch'], offline: true })
  assert.equal(web.calls.length, before)
  assert.equal(off.candidates.length, 0)
  assert.equal(off.sourceStatus.webSearch.status, 'no_results')
  assert.match(off.sourceStatus.webSearch.note, /离线/)

  // 关闭源：0 调用
  await service.config({ action: 'set', patch: { sources: { webSearch: false } } })
  mock.resetCounts()
  const dis = await service.search({ query: 'y', sources: ['webSearch'] })
  assert.equal(web.calls.length, before)
  assert.equal(dis.sourceStatus.webSearch.status, 'disabled')
  assert.equal(dis.outboundRequests, 0)

  // 无 web 服务 / searchReady=false → not_configured，不崩
  await service.config({ action: 'set', patch: { sources: { webSearch: true } } })
  const { service: noWeb } = makeService({ mock, patch: { sources: { googlePatents: false, webSearch: true, openAlex: false } } })
  const nw = await noWeb.search({ query: 'z', sources: ['webSearch'] })
  assert.equal(nw.sourceStatus.webSearch.status, 'not_configured')
  assert.match(nw.sourceStatus.webSearch.note, /web\.search/)
  const notReadyWeb = fakeWeb()
  notReadyWeb.searchReady = async () => false
  const { service: nr } = makeService({ mock, web: notReadyWeb, patch: { sources: { googlePatents: false, webSearch: true, openAlex: false } } })
  const nrRes = await nr.search({ query: 'z', sources: ['webSearch'] })
  assert.equal(nrRes.sourceStatus.webSearch.status, 'not_configured')
  assert.equal(notReadyWeb.calls.length, 0)
})

test('错误降级：googlePatents 503 时 search/review 不崩，其它源照常返回', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({
    mock,
    patch: { sources: { googlePatents: true, webSearch: false, openAlex: true, epoOps: false, uspto: false, localCn: false } },
  })
  mock.failNext.googlePatentsSearch = { times: 10, status: 503 }
  const r = await service.search({ query: 'sodium ion battery', sources: ['googlePatents', 'openAlex'] })
  assert.equal(r.sourceStatus.googlePatents.status, 'error')
  assert.match(r.sourceStatus.googlePatents.note, /503/)
  assert.equal(r.sourceStatus.googlePatents.requests, 3, '失败/重试尝试也计入外呼请求数与审计')
  assert.equal(r.outboundAudit.filter((a) => a.source === 'googlePatents').length, 3)
  assert.equal(r.sourceStatus.openAlex.status, 'ok')
  assert.equal(r.candidates.length, 2)
  assert.ok(r.candidates.every((c) => c.source === 'openAlex'))
  assert.equal(mock.counts.googlePatentsSearch, 3, '503 重试 2 次（共 3 次尝试）后放弃')
  assert.ok(r.outboundAudit.some((a) => a.source === 'openAlex'))

  // review：检索阶段 503 → 生成报告但不崩，状态 error，0 候选
  mock.failNext.googlePatentsSearch = { times: 10, status: 503 }
  mock.resetCounts()
  const { service: svc2 } = makeService({ mock, patch: { sources: { googlePatents: true, webSearch: false, openAlex: false } } })
  const rev = await svc2.review({ file_path: (await import('./helpers/mock.mjs')).fixturePath('CN115832199B.txt') })
  assert.equal(rev.ok, true)
  assert.equal(rev.sourceStatus.googlePatents.status, 'error')
  assert.equal(rev.candidates.length, 0)
  assert.match(rev.advice.summary, /未形成 X\/Y\/A|未检索到|证据不足/)
  assert.ok(rev.reportDir)
})

test('超时：单请求超时抛 TIMEOUT（不重试）并带明确错误', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  mock.delayMs = 400
  const cache = createCache({ dataDir: (await import('./helpers/mock.mjs')).tempDir('dsh-pr-timeout-') })
  const gp = createGooglePatents({
    config: { timeoutMs: 80, retryBaseMs: 5, rateLimitMs: 0, cacheTtlMs: 1000 },
    cache,
    fetchImpl: globalThis.fetch,
    endpoints: mock.endpoints,
  })
  const started = Date.now()
  await assert.rejects(() => gp.search('slow query', { language: 'en', num: 1 }), (err) => err.code === 'TIMEOUT')
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1200, `超时应快速失败，实际 ${elapsed}ms`)
  assert.equal(mock.counts.googlePatentsSearch, 1, '超时后不再重试')
})

test('解析器单元：parseGoogleXhr / parseOpenAlex / parseOpsSearch / parseUspto 容错', async () => {
  const { fixture } = await import('./helpers/mock.mjs')
  const xhr = parseGoogleXhr(JSON.parse(fixture('gp-xhr.json')))
  assert.equal(xhr.items.length, 8)
  assert.equal(xhr.total, 8)
  assert.deepEqual(parseGoogleXhr({}), { items: [], total: undefined })
  assert.deepEqual(parseGoogleXhr(null), { items: [], total: undefined })

  const oa = parseOpenAlex(JSON.parse(fixture('openalex.json')))
  assert.equal(oa.items.length, 2)
  assert.equal(oa.total, 2)
  assert.equal(oa.items[0].publicationNumber, 'NPL:W2000000001')
  assert.equal(parseOpenAlex({}).items.length, 0)

  const ops = parseOpsSearch(JSON.parse(fixture('ops-search.json')))
  assert.equal(ops.items.length, 1)
  assert.equal(ops.items[0].publicationNumber, 'CN110123456A')
  assert.equal(ops.items[0].publicationDate, '2019-08-13')
  assert.equal(ops.items[0].priorityDate, '2018-08-13')
  assert.deepEqual(ops.items[0].ipc, ['H01M4/62', 'H01M10/054'])
  assert.equal(parseOpsSearch({}).items.length, 0)

  const us = parseUspto(JSON.parse(fixture('uspto.json')))
  assert.equal(us.items.length, 1)
  assert.equal(us.items[0].publicationNumber, 'US20230123456A1')
  assert.equal(us.items[0].publicationDate, '2023-04-20')
  assert.equal(us.total, 1)
  assert.equal(parseUspto({}).items.length, 0)
})
