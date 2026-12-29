// v0.1.1 audit regression tests (offline, mock HTTP only). Covers P0/P1/P2
// findings from the pc-home independent audit of v0.1.0.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { startMock, makeService, fakeWeb, fixture, fixturePath, tempDir } from './helpers/mock.mjs'
import { filterAndRank, matchFeature, evaluateCandidate, buildAdvice } from '../lib/evidence.js'
import { parseGoogleXhr, createGooglePatents } from '../lib/sources/googlePatents.js'
import { parseOpsSearch } from '../lib/sources/epoOps.js'
import { parseUspto } from '../lib/sources/uspto.js'
import { parseGooglePatentHtml } from '../lib/html.js'
import { esc } from '../lib/report.js'
import { createCache } from '../lib/cache.js'

const TXT = fixturePath('CN115832199B.txt')
const CLAIM = '1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为2μm至8μm；所述活性物质层的单侧厚度为40μm至90μm。'
const TEXT = `公开号：CN115832199B\n申请日：2022-11-25\n优先权日：2021-11-25\n公开日：2023-01-10\n权利要求书\n${CLAIM}\n说明书\n本发明公开了一种钠离子电池正极极片。`
const GP_ONLY = { sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: false, localCn: false } }

test('P0-1 strict 隐私：patent_search/get/expand 在 privacyMode=strict 下零外呼；refresh 触发 PRIVACY_VIOLATION；切回后恢复', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const web = fakeWeb()
  const { service } = makeService({
    mock,
    web,
    patch: { privacyMode: 'strict', sources: { webSearch: true, googlePatents: true, epoOps: false, uspto: false, openAlex: true, localCn: false } },
  })
  const s = await service.search({ query: 'sodium ion battery', sources: ['googlePatents', 'openAlex', 'webSearch'] })
  assert.equal(mock.total(), 0, `strict 配置下 patent_search 仍外呼：${JSON.stringify(mock.counts)}`)
  assert.equal(web.calls.length, 0, 'strict 配置下 webSearch 不得调用')
  assert.equal(s.outboundRequests, 0)
  assert.deepEqual(s.outboundAudit, [])
  assert.equal(s.privacyMode, 'strict')
  assert.equal(s.sourceStatus.googlePatents.status, 'no_results')
  assert.match(s.sourceStatus.googlePatents.note, /strict\/隐私/)
  assert.equal(s.sourceStatus.openAlex.status, 'no_results')
  assert.equal(s.sourceStatus.webSearch.status, 'disabled')
  assert.match(s.sourceStatus.webSearch.note, /禁止外部 web 搜索/)

  await assert.rejects(() => service.get({ publication_number: 'CN110123456A' }), (e) => e.code === 'CACHE_MISS')
  await assert.rejects(() => service.expand({ publication_number: 'CN110123456A', via: 'family' }), (e) => e.code === 'CACHE_MISS')
  assert.equal(mock.total(), 0, 'strict 配置下 patent_get/expand 不得外呼')

  // Explicit online refresh under strict -> PRIVACY_VIOLATION (no request).
  await assert.rejects(() => service.search({ query: 'x', sources: ['googlePatents'], refresh: true }), /PRIVACY_VIOLATION/)
  await assert.rejects(() => service.get({ publication_number: 'CN110123456A', refresh: true }), /PRIVACY_VIOLATION/)
  await assert.rejects(() => service.expand({ publication_number: 'CN110123456A', via: 'family', refresh: true }), /PRIVACY_VIOLATION/)
  assert.equal(mock.total(), 0)

  // review / compare stay strict.
  const rv = await service.review({ file_path: TXT })
  assert.equal(rv.privacy.mode, 'strict')
  assert.equal(rv.privacy.outboundRequests, 0)
  const cp = await service.compare({ file_path: TXT, candidates: ['CN110123456A'] })
  assert.equal(cp.privacy.mode, 'strict')
  assert.equal(mock.total(), 0)
  assert.equal(cp.advice.xCandidates.length, 0)

  // config test does not probe in strict either.
  const tc = await service.testConnection('googlePatents')
  assert.equal(tc.tested.googlePatents.status, 'disabled')
  assert.equal(tc.tested.googlePatents.requests, 0)
  assert.equal(mock.total(), 0)

  // Switching back to auto restores normal online behavior.
  await service.config({ action: 'set', patch: { privacyMode: 'auto' } })
  const got = await service.get({ publication_number: 'CN110123456A' })
  assert.equal(got.ok, true)
  assert.equal(mock.counts.googlePatentsDetail, 1)
})

test('P0-2 报告转义：标题/申请人/原文摘录/URL 中的 HTML 全部转义，matrix.json 保留原文；CSV 防公式注入', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: GP_ONLY })
  const hostileClaim = `${CLAIM}\n</td><script>alert(1)</script>`
  const seed = [
    {
      publicationNumber: 'CN110123456A',
      title: '<img src=x onerror=alert(1)> | injected',
      applicant: '</td><script>alert(2)</script>',
      publicationDate: '2019-08-13',
      applicationDate: '2019-08-13',
      ipc: ['H01M4/62'],
      url: 'https://example.org/a"><script>alert(3)</script>',
      claims: [{ no: 1, text: hostileClaim }],
    },
    {
      publicationNumber: 'CN112333444A',
      title: '=HYPERLINK("http://evil","x")',
      applicant: '<b>bold</b>',
      publicationDate: '2020-12-01',
      source: 'seed',
    },
  ]
  const r = await service.review({ file_path: TXT, offline: true, seed_hits: seed })
  const md = fs.readFileSync(r.reportPath, 'utf8')
  assert.equal(md.includes('<script>'), false, 'report.md 不得含原始 <script>')
  assert.equal(md.includes('<img'), false, 'report.md 不得含原始 <img>')
  assert.equal(md.includes('<b>bold</b>'), false)
  assert.equal(/onerror=alert\(1\)>/.test(md), false)
  assert.ok(md.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(md.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(md.includes('\\| injected'), '表格分隔符 | 必须转义')
  const matrix = JSON.parse(fs.readFileSync(path.join(r.reportDir, 'matrix.json'), 'utf8'))
  const ev = matrix.matrix[0].features[0].evidence[0]
  assert.ok(ev.quote.includes('</td><script>alert(1)</script>'), 'matrix.json 证据原文保持原样（校验用原文不受转义影响）')
  const csv = fs.readFileSync(path.join(r.reportDir, 'candidates.csv'), 'utf8')
  assert.ok(csv.includes(`"'=HYPERLINK`), 'CSV 公式注入前缀需中和')
  assert.equal(esc('a & b < c > d | e\n"f"'), 'a &amp; b &lt; c &gt; d \\| e &quot;f&quot;')
})

test('P0-3 Google 503 反自动化熔断：同 run 不重试不跑后续查询，审计记实际尝试；冷却/新实例可恢复成功路径', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const html503 = "<html><head><title>Sorry...</title></head><body>We're sorry... your computer or network may be sending automated queries.</body></html>"
  mock.failNext.googlePatentsSearch = { times: 50, status: 503, contentType: 'text/html; charset=UTF-8', body: html503 }
  const { service } = makeService({
    mock,
    patch: { sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: true, localCn: false } },
  })
  const r = await service.review({ file_path: TXT })
  assert.equal(r.ok, true)
  assert.equal(mock.counts.googlePatentsSearch, 1, '首个 503 反自动化后必须熔断：不重试、不跑后续查询')
  assert.equal(r.sourceStatus.googlePatents.status, 'blocked')
  assert.match(r.sourceStatus.googlePatents.note, /反自动化|automated|503/)
  assert.match(r.sourceStatus.googlePatents.note, /熔断/)
  assert.match(r.sourceStatus.googlePatents.note, /web_search|OpenAlex|seed_hits|稍后重试/)
  assert.equal(r.sourceStatus.googlePatents.requests, 1)
  assert.equal(r.sourceStatus.googlePatents.hits, 0)
  // Other sources still run.
  assert.equal(r.sourceStatus.openAlex.status, 'ok')
  assert.ok(mock.counts.openAlex >= 1)
  assert.equal(r.privacy.outboundRequests, mock.total(), '审计计数必须等于真实尝试总数（含失败）')
  assert.equal(r.privacy.audit.length, mock.total())
  const gpAudit = r.privacy.audit.filter((a) => a.source === 'googlePatents')
  assert.equal(gpAudit.length, 1)
  assert.equal(gpAudit[0].status, 503)
  assert.equal(gpAudit[0].error, 'HTTP_503_ANTIBOT')
  // Remaining Google queries recorded as skipped.
  const gpExec = r.queries.executed.filter((e) => e.source === 'googlePatents')
  assert.equal(gpExec.length, 3)
  assert.equal(gpExec.filter((e) => e.status === 'blocked').length, 1)
  assert.equal(gpExec.filter((e) => e.status === 'skipped').length, 2)
  assert.ok(gpExec.filter((e) => e.status === 'skipped').every((e) => /circuit breaker|熔断/.test(e.note)))
  assert.equal(mdHasBlocked(r), true)

  // Same service instance: breaker open -> zero further HTTP.
  const before = mock.total()
  const s2 = await service.search({ query: 'another query', sources: ['googlePatents'] })
  assert.equal(mock.total(), before, '熔断期间同实例不应再发请求')
  assert.equal(s2.sourceStatus.googlePatents.status, 'blocked')
  assert.match(s2.sourceStatus.googlePatents.note, /熔断/)
  assert.equal(s2.outboundRequests, 0)

  // Detail is also blocked by the same breaker and does not send a request.
  await assert.rejects(() => service.get({ publication_number: 'CN110123456A' }), (e) => e.code === 'PROVIDER_BLOCKED' && e.attempts.length === 0)
  assert.equal(mock.total(), before)

  // A fresh service instance (new breaker) can still succeed when Google recovers.
  mock.failNext.googlePatentsSearch = undefined
  const { service: svc2 } = makeService({ mock, patch: GP_ONLY })
  const ok = await svc2.search({ query: 'recovered query', sources: ['googlePatents'] })
  assert.equal(ok.sourceStatus.googlePatents.status, 'ok')
  assert.equal(mock.counts.googlePatentsSearch, 2)
  assert.equal(ok.outboundRequests, 1)
})

function mdHasBlocked(r) {
  const md = fs.readFileSync(r.reportPath, 'utf8')
  return /blocked/.test(md) && /外呼请求数：\*\*\d+\*\*/.test(md)
}

test('P0-3b Google 详情 503 反自动化：attempts 记入审计、熔断生效、不重试', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const html503 = '<html><body>We\'re sorry... automated queries</body></html>'
  mock.failNext.googlePatentsDetail = { times: 20, status: 503, contentType: 'text/html', body: html503 }
  const { service } = makeService({ mock, patch: GP_ONLY })
  await assert.rejects(
    () => service.get({ publication_number: 'CN110123456A' }),
    (e) => e.code === 'HTTP_503_ANTIBOT' && Array.isArray(e.attempts) && e.attempts.length === 1 && e.attempts[0].status === 503,
  )
  assert.equal(mock.counts.googlePatentsDetail, 1, '反自动化 503 不重试')
  const before = mock.total()
  await assert.rejects(() => service.get({ publication_number: 'CN110111111A' }), (e) => e.code === 'PROVIDER_BLOCKED' && e.attempts.length === 0)
  assert.equal(mock.total(), before, '熔断后详情不再外呼')
})

test('P0-4 quote 窗口以命中 span 为中心：尾部命中、超长特征、归一化命中均包含原文', () => {
  const prefix = '本发明公开了一种钠离子电池正极极片，包括集流体和设置在集流体至少一侧表面的活性物质层，'.repeat(12)
  const feature = '活性物质层的单侧厚度为40μm至90μm'
  const section = prefix + feature + '。'
  const ev = matchFeature({ id: 'F1', text: feature, keywords: ['活性物质层', '厚度'] }, [{ kind: 'claim', claimNo: '1', label: '权利要求1', text: section }])
  assert.equal(ev.status, 'hit')
  assert.ok(ev.evidence[0].quote.includes(feature), 'quote 必须包含命中特征')
  assert.ok(ev.evidence[0].quote.length <= 600, '普通特征窗口有合理上限')
  assert.ok(ev.evidence[0].quote.length >= 300, '保留上下文')
  assert.ok(ev.evidence[0].matchedSpan.start > 400)

  // Feature itself longer than the normal window: keep the whole feature.
  const longFeature = '甲'.repeat(700)
  const longSection = '前缀'.repeat(300) + longFeature + '后缀'
  const evLong = matchFeature({ id: 'F2', text: longFeature, keywords: [] }, [{ kind: 'claim', claimNo: '1', label: '权利要求1', text: longSection }])
  assert.equal(evLong.status, 'hit')
  assert.ok(evLong.evidence[0].quote.includes(longFeature), '超长特征必须完整包含')
  assert.ok(evLong.evidence[0].quote.length >= 700)
  assert.equal(evLong.evidence[0].quoteTruncated, false)

  // Normalized (NFKC fullwidth) match at the tail: quote contains the raw matched span.
  const rawFeature = '所述钠离子电池正极活性材料的平均粒径为2μm至8μm'
  const rawSection = prefix + rawFeature + '。'
  const fullwidthSection = rawSection.replace('2μm', '２μm').replace('8μm', '８μm')
  const evNorm = matchFeature({ id: 'F3', text: rawFeature, keywords: [] }, [{ kind: 'claim', claimNo: '1', label: '权利要求1', text: fullwidthSection }])
  assert.equal(evNorm.status, 'hit')
  assert.equal(evNorm.evidence[0].matchType, 'verbatim_normalized_whitespace')
  assert.ok(evNorm.evidence[0].quote.includes('２μm至８μm'), '归一化命中摘录包含原文 span')
})

test('P1-5 抵触申请按本申请申请日（非 cutoff）且限同国；优先权≠申请日', () => {
  const candidates = [
    { publicationNumber: 'CN900000003A', publicationDate: '2023-01-01', applicationDate: '2022-06-01', source: 'seed' }, // true conflict
    { publicationNumber: 'CN900000001A', publicationDate: '2022-06-01', applicationDate: '2021-01-01', source: 'seed' }, // published before filing -> not conflict
    { publicationNumber: 'US20220123456A1', publicationDate: '2023-01-01', applicationDate: '2022-06-01', source: 'seed' }, // other jurisdiction
    { publicationNumber: 'EP4000001A1', publicationDate: '2023-01-01', applicationDate: '2022-06-01', source: 'seed' }, // other jurisdiction
    { publicationNumber: 'CN900000004A', publicationDate: '2023-01-01', source: 'seed' }, // missing app date, late pub
    { publicationNumber: 'CN900000002A', publicationDate: '2020-01-01', applicationDate: '2019-01-01', source: 'seed' }, // prior art
  ]
  const fr = filterAndRank({ candidates, cutoff: '2021-11-25', applicationDate: '2022-11-25', country: 'CN', features: [] })
  assert.deepEqual(fr.conflictApplications.map((c) => c.publicationNumber), ['CN900000003A'])
  assert.match(fr.conflictApplications[0].note, /申请日 2022-06-01 < 本申请申请日 2022-11-25/)
  assert.deepEqual(fr.conflictUnknown.map((c) => c.publicationNumber), ['CN900000004A'])
  assert.deepEqual(fr.eligible.map((c) => c.publicationNumber), ['CN900000002A'])
  const excludedIds = fr.excluded.map((e) => e.publicationNumber)
  assert.ok(excludedIds.includes('CN900000001A'), '在申请日前已公开的文献不得误列抵触申请')
  assert.ok(excludedIds.includes('US20220123456A1') && excludedIds.includes('EP4000001A1'))
  assert.equal(fr.conflictApplications.length, 1)
  for (const e of fr.excluded) {
    if (String(e.publicationNumber).startsWith('US') || String(e.publicationNumber).startsWith('EP')) {
      assert.match(e.note, /非CN抵触申请/)
    }
  }
  assert.deepEqual(fr.dateContext, { cutoff: '2021-11-25', applicationDate: '2022-11-25', applicationDateSource: 'application', country: 'CN' })
  // Fallback when applicationDate is omitted (flagged in dateContext).
  const fb = filterAndRank({ candidates, cutoff: '2021-11-25', features: [] })
  assert.equal(fb.dateContext.applicationDateSource, 'cutoff_fallback')
  assert.equal(fb.dateContext.applicationDate, '2021-11-25')
})

test('P1-5b 服务集成：优先权 2021-11-25 / 申请日 2022-11-25 时抵触申请按申请日判定', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: GP_ONLY })
  const seeds = [
    { publicationNumber: 'CN900000003A', title: '真抵触', publicationDate: '2023-01-01', applicationDate: '2022-06-01', source: 'seed' },
    { publicationNumber: 'CN900000001A', title: '申请日前已公开', publicationDate: '2022-06-01', applicationDate: '2021-01-01', source: 'seed' },
    { publicationNumber: 'US20220123456A1', title: '他国', publicationDate: '2023-01-01', applicationDate: '2022-06-01', source: 'seed' },
  ]
  const r = await service.review({ text: TEXT, offline: true, seed_hits: seeds })
  assert.deepEqual(r.conflictApplications.map((c) => c.publicationNumber), ['CN900000003A'])
  assert.ok(r.excluded.some((e) => e.publicationNumber === 'CN900000001A'))
  assert.ok(r.excluded.some((e) => e.publicationNumber === 'US20220123456A1'))
  assert.equal(r.manifest.dateContext.applicationDate, '2022-11-25')
  const md = fs.readFileSync(r.reportPath, 'utf8')
  assert.match(md, /本申请申请日：\*\*2022-11-25\*\*/)
  assert.match(md, /同国（CN）申请日 < 本申请申请日/)
})

test('P1-6 patent_compare 缺 cutoff：needsInput、0 外呼、无 X/Y；有 cutoff 时排除晚公开候选', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: GP_ONLY })
  const noDateText = `权利要求书\n${CLAIM}\n说明书\n本发明公开了一种钠离子电池正极极片。`
  const missing = await service.compare({ text: noDateText, candidates: ['CN110123456A'] })
  assert.ok(missing.needsInput.some((x) => /cutoff/.test(x)))
  assert.deepEqual(missing.advice.xCandidates, [])
  assert.deepEqual(missing.rows, [])
  assert.equal(mock.total(), 0, '缺 cutoff 不得外呼')

  // Publication-number-only without cutoff also makes zero requests.
  const pnOnly = await service.compare({ publication_number: 'CN115832199B', candidates: ['CN110123456A'] })
  assert.ok(pnOnly.needsInput.some((x) => /cutoff/.test(x)))
  assert.equal(mock.total(), 0)

  const c = await service.compare({ text: TEXT, cutoff_date: '2021-11-25', candidates: ['CN115832199A', 'CN110123456A', 'CN115832199B'] })
  const late = c.rows.find((r) => r.publicationNumber === 'CN115832199A')
  assert.equal(late.dateEligible, false)
  assert.equal(late.dateStatus, 'excluded')
  assert.equal(c.advice.xCandidates.includes('CN115832199A'), false)
  assert.deepEqual(c.advice.xCandidates, ['CN110123456A'])
  assert.equal(c.advice.label, 'X')
  const self = c.rows.find((r) => r.publicationNumber === 'CN115832199B')
  assert.equal(self.dateEligible, false)
  assert.equal(self.dateReason, 'target_itself')
  assert.equal(c.outboundRequests, 2, 'compare 外呼审计计数=2（目标自身不取详情）')
  assert.equal(c.outboundAudit.length, 2)
  assert.ok(c.outboundAudit.every((a) => a.source === 'googlePatents' && /^compare:/.test(a.queryId)))
  assert.equal(mock.counts.googlePatentsDetail, 2, '晚公开候选与在先候选取详情；目标自身不取详情')
})

test('P1-8 外呼失败审计：review/search/detail 失败与重试尝试计入 requests/audit；超时错误带 attempts', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  mock.failNext.googlePatentsSearch = { times: 50, status: 503 }
  const { service } = makeService({ mock, patch: GP_ONLY })
  const r = await service.review({ file_path: TXT })
  assert.equal(mock.total(), 9, '3 条检索式 × 3 次尝试')
  assert.equal(r.sourceStatus.googlePatents.status, 'error')
  assert.equal(r.sourceStatus.googlePatents.requests, 9)
  assert.equal(r.privacy.outboundRequests, 9)
  assert.equal(r.privacy.audit.length, 9)
  assert.ok(r.privacy.audit.every((a) => a.source === 'googlePatents' && a.status === 503 && a.error === 'HTTP_503'))
  assert.equal(r.queries.executed.filter((e) => e.source === 'googlePatents').every((e) => e.tries === 3 && e.status === 'error'), true)
  const md = fs.readFileSync(r.reportPath, 'utf8')
  assert.match(md, /外呼请求数：\*\*9\*\*/)
  assert.match(md, /块|blocked|error/)

  mock.failNext.googlePatentsSearch = { times: 50, status: 503 }
  mock.resetCounts()
  const { service: s2 } = makeService({ mock, patch: GP_ONLY })
  const sr = await s2.search({ query: 'failing search', sources: ['googlePatents'] })
  assert.equal(sr.sourceStatus.googlePatents.status, 'error')
  assert.equal(sr.sourceStatus.googlePatents.requests, 3)
  assert.equal(sr.outboundRequests, 3)
  assert.equal(sr.outboundAudit.length, 3)
  assert.equal(mock.total(), 3)

  // Detail failure attempts are counted and audited too.
  mock.failNext.googlePatentsSearch = undefined
  mock.failNext.googlePatentsDetail = { times: 20, status: 503 }
  mock.resetCounts()
  const { service: s3 } = makeService({ mock, patch: { ...GP_ONLY, detailTopN: 1 } })
  const rd = await s3.review({ file_path: TXT })
  // detailTopN=1 时，首个详情失败会回退尝试下一候选（候选尝试上限 2×N=2），因此为 2 个详情 × 3 次尝试
  assert.equal(mock.counts.googlePatentsDetail, 6, '回退 2 个详情候选 × 3 次尝试')
  assert.equal(rd.sourceStatus.googlePatents.requests, mock.total())
  assert.equal(rd.privacy.outboundRequests, mock.total())
  assert.equal(rd.privacy.audit.length, mock.total())
  assert.ok(rd.matrix[0].features.every((f) => f.status === 'unverified'))

  // Timeout error carries attempts.
  const mock2 = await startMock()
  t.after(() => mock2.close())
  mock2.delayMs = 400
  const cache = createCache({ dataDir: tempDir('dsh-pr-timeout-') })
  const gp = createGooglePatents({ config: { timeoutMs: 60, retryBaseMs: 5, rateLimitMs: 0, cacheTtlMs: 1000 }, cache, fetchImpl: globalThis.fetch, endpoints: mock2.endpoints })
  await assert.rejects(() => gp.search('slow query', { language: 'en', num: 1 }), (err) => err.code === 'TIMEOUT' && Array.isArray(err.attempts) && err.attempts.length === 1 && err.attempts[0].error === 'timeout')
  assert.equal(mock2.counts.googlePatentsSearch, 1)
})

test('P1-9 详情页公开日优先 citation_publication_date / itemprop，解析优先权日与申请日；review 目标公开日正确', async (t) => {
  const real = parseGooglePatentHtml(fixture('gp-real-meta.html'), { publicationNumber: 'CN115832199B' })
  assert.equal(real.publicationDate, '2024-09-06')
  assert.equal(real.priorityDate, '2022-12-02')
  assert.equal(real.applicationDate, '2022-12-02')

  const d4 = parseGooglePatentHtml(fixture('gp-D4.html'), { publicationNumber: 'CN115832199A' })
  assert.equal(d4.publicationDate, '2022-12-27', 'DC.date (dateSubmitted=2021-11-25) 不应覆盖 publication_date')
  assert.equal(d4.priorityDate, '2021-11-25')
  assert.equal(d4.applicationDate, '2022-11-25')

  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: GP_ONLY })
  const d = await service.get({ publication_number: 'CN115832199B' })
  assert.equal(d.detail.publicationDate, '2024-09-06')
  assert.equal(d.detail.priorityDate, '2022-12-02')
  assert.equal(d.detail.applicationDate, '2022-12-02')

  const r = await service.review({ publication_number: 'CN115832199B', cutoff_date: '2021-11-25', sources: ['googlePatents'], detail_top_n: 0 })
  assert.equal(r.target.targetDetailFetched, true)
  assert.equal(r.target.publicationDate, '2024-09-06')
  assert.equal(r.target.priorityDate, '2022-12-02')
  assert.equal(r.target.applicationDate, '2022-12-02')
})

test('P1-10 归一化口径：大小写/去空白归一化仅降级为部分（不计 X/Y）；逐字与 NFKC/空白命中区分', () => {
  const featCase = { id: 'F1', text: 'SODIUM ION BATTERY', keywords: ['sodium'] }
  const evCase = evaluateCandidate({ candidate: { publicationNumber: 'CN600000001A' }, detail: { claims: [{ no: 1, text: 'A sodium ion battery positive electrode' }] }, features: [featCase], url: 'u' })
  assert.equal(evCase.features[0].status, 'partial')
  assert.equal(evCase.features[0].normalizedOnly, true)
  assert.equal(evCase.features[0].evidence[0].matchType, 'verbatim_normalized_case')
  assert.equal(evCase.summary.hits, 0)
  assert.equal(evCase.summary.normalizedOnly, 1)
  assert.notEqual(buildAdvice({ features: [featCase], matrix: [evCase] }).label, 'X')

  const featTight = { id: 'F2', text: '钠 离子 电池', keywords: ['钠', '电池'] }
  const evTight = evaluateCandidate({ candidate: { publicationNumber: 'CN600000002A' }, detail: { claims: [{ no: 1, text: '一种钠离子电池' }] }, features: [featTight], url: 'u' })
  assert.equal(evTight.features[0].status, 'partial')
  assert.equal(evTight.features[0].evidence[0].matchType, 'verbatim_normalized_whitespace_tight')
  assert.equal(evTight.summary.hits, 0)

  // Exact verbatim vs NFKC/whitespace-normalized both count as hit, distinguished by grade/exactSubstring.
  const features = [{ id: 'F1', text: '一种钠离子电池的正极极片', keywords: [] }, { id: 'F2', text: '平均粒径为2μm至8μm', keywords: [] }]
  const evHit = evaluateCandidate({ candidate: { publicationNumber: 'CN600000003A' }, detail: { claims: [{ no: 1, text: '一种钠离子电池的正极极片，平均粒径为２μm至８μm' }] }, features, url: 'u' })
  assert.equal(evHit.summary.hits, 2)
  assert.equal(evHit.features[0].evidence[0].grade, 'exact')
  assert.equal(evHit.features[0].evidence[0].exactSubstring, true)
  assert.equal(evHit.features[1].evidence[0].grade, 'normalized_whitespace')
  assert.equal(evHit.features[1].evidence[0].exactSubstring, false)
  assert.equal(evHit.summary.exactHits, 1)
  assert.equal(evHit.summary.normalizedHits, 1)
  assert.equal(buildAdvice({ features, matrix: [evHit] }).label, 'X')
})

test('P2 sources:[] 视为 0 源：不发请求；只有 undefined/null 才表示全部启用源', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: GP_ONLY })
  const r = await service.review({ file_path: TXT, sources: [] })
  assert.equal(mock.total(), 0)
  assert.equal(r.privacy.outboundRequests, 0)
  assert.equal(r.sourceStatus.googlePatents.status, 'disabled')
  assert.match(r.sourceStatus.googlePatents.note, /未选择/)
  const s = await service.search({ query: 'sodium ion battery', sources: [] })
  assert.equal(mock.total(), 0)
  assert.equal(s.candidates.length, 0)
  assert.deepEqual(s.sourceStatus, {})
  // undefined still means all enabled.
  const r2 = await service.review({ file_path: TXT })
  assert.ok(mock.counts.googlePatentsSearch >= 1)
  assert.ok(r2.candidates.length > 0)
})

test('P2 seed 无 fetchedAt：不盖当前时间，报告标 seed（未提供抓取日）', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: GP_ONLY })
  const seeds = [
    { publicationNumber: 'CN110123456A', title: 'seed 无抓取日', publicationDate: '2019-08-13', applicationDate: '2019-08-13', claims: [{ no: 1, text: CLAIM }] },
    { publicationNumber: 'CN112333444A', title: 'seed 带抓取日', publicationDate: '2020-12-01', applicationDate: '2020-12-01', fetchedAt: '2026-12-01T00:00:00.000Z', claims: [{ no: 1, text: CLAIM }] },
  ]
  const r = await service.review({ file_path: TXT, offline: true, seed_hits: seeds })
  const a = r.matrix.find((m) => m.publicationNumber === 'CN110123456A')
  assert.equal(a.fetchedAt, undefined)
  assert.equal(a.origin, 'seed')
  assert.equal(a.fetchedAtProvided, false)
  assert.ok(a.features.every((f) => f.evidence.every((e) => e.fetchedAt === undefined)))
  const b = r.matrix.find((m) => m.publicationNumber === 'CN112333444A')
  assert.equal(b.fetchedAt, '2026-12-01T00:00:00.000Z')
  const md = fs.readFileSync(r.reportPath, 'utf8')
  assert.match(md, /seed（未提供抓取日）/)
  assert.match(md, /2026-12-01T00:00:00\.000Z/)
})

test('P2 Y 判定只按逐字命中数计 50%，关键词 partial 不再把主候选抬成 Y', () => {
  const features = ['F1', 'F2', 'F3', 'F4', 'F5'].map((id) => ({ id, text: `特征${id}`, keywords: [] }))
  const mk = (pub, statuses) => ({
    publicationNumber: pub,
    detailAvailable: true,
    summary: {
      total: 5,
      hits: statuses.filter((s) => s === 'hit').length,
      partials: statuses.filter((s) => s === 'partial').length,
      misses: statuses.filter((s) => s === 'miss').length,
      unverified: 0,
      coverage: (statuses.filter((s) => s === 'hit').length + 0.5 * statuses.filter((s) => s === 'partial').length) / 5,
      hitCoverage: statuses.filter((s) => s === 'hit').length / 5,
      fullCoverage: statuses.every((s) => s === 'hit'),
    },
    features: features.map((f, i) => ({ featureId: f.id, featureText: f.text, status: statuses[i], evidence: [], keywordCoverage: 0, matchedKeywords: [] })),
  })
  // 2 hits + 2 partial (weighted 0.6, old logic would choose Y) + F5 hit by helper -> now hits/n = 0.4 < 0.5 => no Y.
  const p1 = mk('CN700000001A', ['hit', 'hit', 'partial', 'partial', 'miss'])
  const helper = mk('CN700000002A', ['miss', 'miss', 'hit', 'hit', 'hit'])
  const advice = buildAdvice({ features, matrix: [p1, helper] })
  assert.equal(advice.yCandidates.length, 0, 'partial 不计入 50% 覆盖阈值')
  assert.ok(!advice.yCandidates.some((y) => y.primary === 'CN700000001A'))

  // 3 hits + 1 partial of 5 (hitCoverage 0.6) -> Y allowed, missing incl. partial must be complemented.
  const p2 = mk('CN700000003A', ['hit', 'hit', 'hit', 'partial', 'miss'])
  const helper2 = mk('CN700000004A', ['miss', 'miss', 'miss', 'hit', 'hit'])
  const advice2 = buildAdvice({ features, matrix: [p2, helper2] })
  assert.equal(advice2.label, 'Y')
  assert.equal(advice2.yCandidates[0].primary, 'CN700000003A')
  assert.deepEqual(advice2.yCandidates[0].partialFeatures, ['F4'])
  assert.match(advice2.yCandidates[0].note, /部分命中/)
})

test('P2 concurrency=1 时源间按 cfg.concurrency 串行（mapLimit），不再全源 Promise.all', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  mock.delayMs = 40
  const { service } = makeService({
    mock,
    patch: {
      concurrency: 1,
      rateLimitMs: 0,
      sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: true, localCn: false },
    },
  })
  const r = await service.review({ file_path: TXT })
  assert.equal(r.ok, true)
  assert.ok(mock.total() >= 4)
  assert.equal(mock.maxActive, 1, `concurrency=1 时并发请求数应 ≤1，实际 ${mock.maxActive}`)
})

test('P2 xhr family_metadata / 无 ipc/cpc 容错；OPS 命名空间兼容；USPTO publicationBag 兼容', () => {
  const payload = {
    results: {
      total_num_results: 1,
      cluster: [{ result: [{ patent: { publication_number: 'CN115832199B', title: 'T', publication_date: '2024-09-06', priority_date: '2022-12-02', filing_date: '2022-12-02', assignee: 'A', family_metadata: { family_id: 'FAM-123' } } }] }],
    },
  }
  const parsed = parseGoogleXhr(payload)
  assert.equal(parsed.items[0].familyId, 'FAM-123')
  assert.deepEqual(parsed.items[0].ipc, [])
  assert.deepEqual(parsed.items[0].cpc, [])
  const arrFam = parseGoogleXhr({ results: { cluster: [{ result: [{ patent: { publication_number: 'CN123456789A', family_metadata: [{ family_id: 'F2' }] } }] }] } })
  assert.equal(arrFam.items[0].familyId, 'F2')

  const opsPayload = {
    'ops:world-patent-data': {
      'ops:biblio-search': {
        '@total-result-count': '1',
        'ops:search-result': {
          'ops:exchange-documents': [
            {
              'ops:exchange-document': {
                '@country': 'CN',
                '@doc-number': '110123456',
                '@kind': 'A',
                'ops:bibliographic-data': {
                  'ops:invention-title': { $: '一种钠离子电池' },
                  'ops:publication-reference': { 'ops:document-id': { 'ops:date': { $: '2019-08-13' } } },
                  'ops:application-reference': { 'ops:document-id': { 'ops:date': { $: '2018-08-13' } } },
                  'ops:priority-claims': { 'ops:priority-claim': { 'ops:document-id': { 'ops:date': { $: '2017-08-13' } } } },
                  'ops:parties': { 'ops:applicants': { 'ops:applicant': { 'ops:applicant-name': { 'ops:name': { $: '某公司' } } } } },
                },
              },
            },
          ],
        },
      },
    },
  }
  const ops = parseOpsSearch(opsPayload)
  assert.equal(ops.items.length, 1)
  assert.equal(ops.items[0].publicationNumber, 'CN110123456A')
  assert.equal(ops.items[0].publicationDate, '2019-08-13')
  assert.equal(ops.items[0].applicationDate, '2018-08-13')
  assert.equal(ops.items[0].priorityDate, '2017-08-13')
  assert.equal(ops.items[0].title, '一种钠离子电池')
  assert.equal(ops.items[0].applicant, '某公司')

  const us = parseUspto({
    patentFileWrapperDataBag: [
      {
        applicationNumberText: '17/123456',
        publicationBag: [{ publicationNumberText: 'US20230123456A1', publicationDate: '2023-04-20' }],
        applicationStatusBag: [{ applicationFilingDate: '2021-10-01' }],
        inventionTitle: 'Sodium ion battery',
        applicantBag: [{ applicantName: 'Example Corp.' }],
        ipcClassificationBag: [{ ipcCode: 'H01M 4/62' }],
      },
    ],
  })
  assert.equal(us.items.length, 1)
  assert.equal(us.items[0].publicationNumber, 'US20230123456A1')
  assert.equal(us.items[0].publicationDate, '2023-04-20')
  assert.equal(us.items[0].applicationDate, '2021-10-01')
})
