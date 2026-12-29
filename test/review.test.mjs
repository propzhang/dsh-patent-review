import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { parseCase } from '../lib/parse.js'
import { splitFeatures } from '../lib/features.js'
import { startMock, makeService, fakeWeb, fixture, fixturePath, tempDir } from './helpers/mock.mjs'
import { createTools, TOOL_NAMES } from '../lib/tools.js'

const TXT = fixturePath('CN115832199B.txt')
const ALL_GP_OA = { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: true, localCn: false }

test('patent_review end-to-end (mock): X candidate, Y combination, conflict single list, family dedupe, A–G report, audit', async () => {
  const mock = await startMock()
  try {
    const { service, dataDir } = makeService({ mock, patch: { sources: ALL_GP_OA } })
    const r = await service.review({ file_path: TXT })
    assert.equal(r.ok, true)
    assert.equal(r.needsInput.length, 0)
    assert.equal(r.target.publicationNumber, 'CN115832199B')
    assert.equal(r.cutoff.date, '2021-11-25')
    assert.equal(r.cutoff.source, 'priority')
    assert.equal(r.privacy.mode, 'standard')
    assert.equal(r.privacy.localOnly, false)
    assert.equal(r.features.length, 5)
    assert.equal(r.featuresSource, 'rule')
    assert.ok(r.queries.queries.length >= 4)

    // Source status and audit
    assert.equal(r.sourceStatus.googlePatents.status, 'ok')
    assert.ok(r.sourceStatus.googlePatents.requests >= 3)
    assert.equal(r.sourceStatus.openAlex.status, 'ok')
    assert.equal(r.sourceStatus.webSearch.status, 'disabled')
    assert.equal(r.sourceStatus.epoOps.status, 'disabled')
    assert.equal(r.sourceStatus.uspto.status, 'disabled')
    assert.equal(r.sourceStatus.localCn.status, 'disabled')
    assert.equal(r.privacy.outboundRequests, mock.total(), 'audit count equals actual mock HTTP requests')
    assert.ok(r.privacy.outboundRequests > 0)
    assert.equal(r.privacy.audit.length, r.privacy.outboundRequests)
    const auditJson = JSON.stringify(r.privacy.audit)
    assert.equal(/平均粒径为2μm至8μm/.test(auditJson), false, 'audit must not include claim full text')
    assert.ok(r.privacy.audit.every((a) => a.source && a.at && a.url))
    assert.ok(r.privacy.audit.every((a) => !/api_key=|Authorization|Bearer /.test(String(a.url))))

    // Candidate filtering: target itself excluded; family duplicates merged; conflict and excluded separated.
    const ids = r.candidates.map((c) => c.publicationNumber || c.recordId)
    assert.ok(ids.includes('CN110123456A'))
    assert.ok(ids.includes('CN111222333A'))
    assert.ok(ids.includes('CN112333444A'))
    assert.equal(ids.includes('CN115832199A'), false, 'target itself must not be a prior-art candidate')
    assert.equal(ids.includes('CN110123456B'), false, 'base duplicate merged')
    assert.equal(ids.includes('CN111222333B'), false, 'family duplicate merged')
    assert.deepEqual(r.conflictApplications.map((c) => c.publicationNumber), ['CN113444555A'])
    assert.ok(r.excluded.some((x) => x.publicationNumber === 'CN114555666A'))
    assert.equal(r.duplicates.length, 2)
    assert.equal(r.conflictApplications[0].adviceLabel, '抵触申请（单列）')
    assert.equal(r.undated.length, 0, 'NPL W1 has a known publication date before cutoff; late NPL W2 is excluded, not undated')
    assert.ok(r.excluded.some((x) => x.publicationNumber === 'NPL:W2000000002'))

    // Evidence + advice
    assert.equal(r.advice.label, 'X')
    assert.deepEqual(r.advice.xCandidates, ['CN110123456A'])
    assert.ok(r.advice.yCandidates.some((y) => y.primary === 'CN111222333A' && y.complements.some((c) => c.featureId === 'F4' && c.candidates.includes('CN112333444A'))))
    const m1 = r.matrix.find((m) => m.publicationNumber === 'CN110123456A')
    assert.equal(m1.summary.hits, 5)
    assert.equal(m1.summary.fullCoverage, true)
    for (const f of m1.features) {
      assert.equal(f.status, 'hit', f.featureId)
      assert.ok(m1.detailUrl || f.evidence[0].url)
      assert.ok(f.evidence[0].quote.length > 5)
      assert.ok(f.evidence[0].fetchedAt)
    }
    const m2 = r.matrix.find((m) => m.publicationNumber === 'CN111222333A')
    assert.equal(m2.summary.hits, 3)
    const m3 = r.matrix.find((m) => m.publicationNumber === 'CN112333444A')
    assert.equal(m3.summary.hits, 2)
    assert.equal(m3.features.find((f) => f.featureId === 'F4').status, 'hit')
    assert.equal(m3.features.find((f) => f.featureId === 'F5').status, 'hit')
    const npl = r.matrix.find((m) => m.publicationNumber === 'NPL:W2000000001')
    assert.equal(npl.detailAvailable, false)
    assert.equal(npl.summary.unverified, 5)
    assert.ok(npl.features.every((f) => f.evidence.length === 0), 'no fabricated evidence for unverified details')
    assert.equal(r.advice.candidateLabels['NPL:W2000000001'], '未核验')
    // D1 must rank first (deterministic score).
    assert.equal(r.candidates[0].publicationNumber, 'CN110123456A')
    assert.equal(r.candidates[0].adviceLabel, 'X')

    // Report files
    assert.ok(r.reportDir.startsWith(path.join(dataDir, 'reports')))
    for (const f of ['report.md', 'candidates.json', 'matrix.json', 'queries.json', 'manifest.json', 'candidates.csv', 'advice_draft.json', 'audit.jsonl']) {
      assert.ok(fs.existsSync(path.join(r.reportDir, f)), `missing ${f}`)
      assert.ok(fs.statSync(path.join(r.reportDir, f)).size > 0, `empty ${f}`)
    }
    const md = fs.readFileSync(path.join(r.reportDir, 'report.md'), 'utf8')
    for (const heading of ['## A.', '## B.', '## C.', '## D.', '## E.', '## F.', '## G.']) assert.ok(md.includes(heading), `missing ${heading}`)
    assert.ok(md.includes('仅供审查辅助草稿，不构成法律结论'))
    assert.ok(md.includes('CN110123456A'))
    assert.ok(md.includes('X 类候选'))
    assert.ok(md.includes('抵触申请'))
    assert.ok(md.includes('未核验'))
    assert.ok(md.includes('A26.3 充分公开：需人工复核 / 未自动判定'))
    assert.ok(md.includes('A26.4 清楚性/支持：需人工复核 / 未自动判定'))
    assert.ok(md.includes('A22.2 新颖性线索'))
    assert.ok(md.includes('A22.3 创造性线索'))
    assert.ok(md.includes(`外呼请求数：**${r.privacy.outboundRequests}**`))
    assert.ok(md.includes('逐字'))
    assert.ok(!md.includes('应当授权'), 'must not assert legal conclusions')
    const manifest = JSON.parse(fs.readFileSync(path.join(r.reportDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.privacy.outboundRequests, r.privacy.outboundRequests)
    assert.equal(manifest.decision.label, 'X')
    assert.equal(manifest.cutoff.date, '2021-11-25')
    assert.equal(manifest.files['report.md'].sha256.length, 64)
    assert.equal(manifest.files['report.md'].sha256, (await import('../lib/util.js')).sha256Hex(fs.readFileSync(path.join(r.reportDir, 'report.md'))))
    const cand = JSON.parse(fs.readFileSync(path.join(r.reportDir, 'candidates.json'), 'utf8'))
    assert.equal(cand.candidates.length, r.candidates.length)
    assert.equal(cand.conflictApplications.length, 1)
    const mat = JSON.parse(fs.readFileSync(path.join(r.reportDir, 'matrix.json'), 'utf8'))
    assert.equal(mat.matrix.length, r.matrix.length)
    assert.ok(mat.advice.note.includes('不构成'))
    // CSV sanity
    const csv = fs.readFileSync(path.join(r.reportDir, 'candidates.csv'), 'utf8').trim().split('\n')
    assert.equal(csv.length, r.candidates.length + 1)
    assert.ok(csv[0].startsWith('rank,publicationNumber,title'))
    // Audit log has one entry per outbound request, no secrets or claim full text.
    const auditLines = fs.readFileSync(path.join(r.reportDir, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(auditLines.length, r.privacy.outboundRequests)
    assert.equal(/平均粒径为2μm至8μm/.test(auditLines.join('\n')), false)
  } finally {
    await mock.close()
  }
})

test('patent_review tools register 8 tools and patent_review execute returns summary with report path', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: ALL_GP_OA } })
    const tools = createTools({ service })
    assert.deepEqual(tools.map((t) => t.name), TOOL_NAMES)
    assert.equal(tools.length, 8)
    for (const t of tools) {
      assert.equal(t.host, 'independent')
      assert.equal(t.output.schema.properties.ok.type, 'boolean')
      assert.equal(typeof t.execute, 'function')
    }
    const r = await tools.find((t) => t.name === 'patent_review').execute({ file_path: TXT })
    assert.equal(r.ok, true)
    assert.match(r.text, /专利审查报告草稿/)
    assert.match(r.text, /报告目录：/)
    assert.match(r.text, /初步建议标签（草稿）：X/)
    assert.match(r.text, /不构成法律结论/)
    const seedsOut = await tools.find((t) => t.name === 'patent_search').execute({ query: '钠离子电池 正极极片', sources: ['googlePatents'], max_results: 5 })
    assert.equal(seedsOut.ok, true)
    assert.match(seedsOut.text, /---SEED_HITS_JSON---/)
    const m = seedsOut.text.match(/---SEED_HITS_JSON---\n([\s\S]*?)\n---END_SEED_HITS_JSON---/)
    const payload = JSON.parse(m[1])
    assert.ok(Array.isArray(payload.seed_hits) && payload.seed_hits.length >= 1)
    assert.ok(payload.seed_hits[0].publicationNumber)
    assert.equal(typeof payload.seed_hits[0].title, 'string')
    // Bad args -> structured error, not throw.
    const bad = await tools.find((t) => t.name === 'patent_get').execute({ publication_number: 'not-a-number' })
    assert.equal(bad.ok, false)
    assert.match(bad.text, /专利审查错误/)
    const cfgGet = await tools.find((t) => t.name === 'patent_config').execute({ action: 'get' })
    assert.equal(cfgGet.ok, true)
    assert.match(cfgGet.text, /源开关/)
    const setRes = await tools.find((t) => t.name === 'patent_config').execute({ action: 'set', patch: { searchDepth: 'fast', sources: { uspto: true } } })
    assert.equal(setRes.ok, true)
    assert.match(setRes.text, /检索深度：fast/)
    assert.match(setRes.text, /uspto=开/)
    const badSet = await tools.find((t) => t.name === 'patent_config').execute({ action: 'set', patch: { searchDepth: 'turbo' } })
    assert.equal(badSet.ok, false)
    assert.match(badSet.text, /searchDepth/)
  } finally {
    await mock.close()
  }
})

test('strict/offline review: zero HTTP, zero outbound audit, unverified matrix, no auto-fallback online', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: ALL_GP_OA } })
    const r = await service.review({ file_path: TXT, offline: true })
    assert.equal(mock.total(), 0, 'offline/strict must make exactly zero HTTP requests')
    assert.equal(r.privacy.mode, 'strict')
    assert.equal(r.privacy.localOnly, true)
    assert.equal(r.privacy.outboundRequests, 0)
    assert.deepEqual(r.privacy.audit, [])
    assert.ok(r.privacy.reasons.includes('offline_flag'))
    assert.equal(r.sourceStatus.googlePatents.status, 'no_results')
    assert.match(r.sourceStatus.googlePatents.note, /strict\/离线/)
    assert.equal(r.sourceStatus.openAlex.status, 'no_results')
    assert.equal(r.sourceStatus.webSearch.status, 'disabled')
    assert.equal(r.candidates.length, 0)
    assert.equal(r.advice.label, 'none')
    assert.equal(r.matrix.length, 0)
    const md = fs.readFileSync(path.join(r.reportDir, 'report.md'), 'utf8')
    assert.match(md, /strict\/离线模式/)
    assert.match(md, /外呼请求数：\*\*0\*\*/)
    assert.match(md, /未检索到/)
    assert.match(md, /不自动降级|不会自动降级/)
    // No report/audit leakage of claim text as outbound query.
    const manifest = JSON.parse(fs.readFileSync(path.join(r.reportDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.privacy.outboundRequests, 0)
  } finally {
    await mock.close()
  }
})

test('strict/offline with explicit seed_hits (with claims) produces evidence without any network', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: ALL_GP_OA } })
    const c = await parseCase({ file_path: TXT })
    const features = splitFeatures(c.independentClaims[0].text)
    const claimText = `1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为2μm至8μm；所述活性物质层的单侧厚度为40μm至90μm。`
    const seed = [{
      publicationNumber: 'CN110123456A', title: '一种钠离子电池正极极片及其制备方法', publicationDate: '2019-08-13', applicationDate: '2019-08-13', priorityDate: '2018-08-13',
      ipc: ['H01M4/62'], source: 'seed', snippet: '钠离子电池正极极片',
      claims: [{ no: 1, text: claimText }],
      descriptionText: '[0001] 本发明涉及钠离子电池正极极片。',
    }]
    const r = await service.review({ file_path: TXT, offline: true, features_json: JSON.stringify(features), seed_hits: JSON.stringify(seed) })
    assert.equal(mock.total(), 0)
    assert.equal(r.privacy.mode, 'strict')
    assert.equal(r.privacy.outboundRequests, 0)
    assert.equal(r.conflictApplications.length, 0)
    const d1 = r.candidates.find((x) => x.publicationNumber === 'CN110123456A')
    assert.ok(d1, 'seed candidate present')
    assert.equal(d1.source, 'seed')
    assert.equal(r.advice.label, 'X')
    assert.equal(r.matrix[0].summary.hits, 5)
    assert.ok(r.matrix[0].features.every((f) => f.status === 'hit' && f.evidence.length === 1))
    const md = fs.readFileSync(path.join(r.reportDir, 'report.md'), 'utf8')
    assert.match(md, /外呼请求数：\*\*0\*\*/)
    assert.match(md, /X 类候选/)
    assert.equal(mock.total(), 0)
  } finally {
    await mock.close()
  }
})

test('offline review reuses local cache from an earlier online run with zero HTTP', async () => {
  const mock = await startMock()
  try {
    const dataDir = tempDir()
    const { service } = makeService({ mock, dataDir, patch: { sources: ALL_GP_OA } })
    const online = await service.review({ file_path: TXT })
    assert.equal(online.privacy.mode, 'standard')
    assert.ok(mock.total() > 0)
    const before = mock.total()
    const { service: offlineService } = makeService({ mock, dataDir, patch: { sources: ALL_GP_OA } })
    const r = await offlineService.review({ file_path: TXT, offline: true })
    assert.equal(mock.total(), before, 'offline run must not add any HTTP requests')
    assert.equal(r.privacy.mode, 'strict')
    assert.equal(r.privacy.outboundRequests, 0)
    assert.equal(r.sourceStatus.googlePatents.status, 'ok')
    assert.equal(r.sourceStatus.googlePatents.requests, 0)
    assert.match(r.sourceStatus.googlePatents.note, /本地缓存/)
    assert.equal(r.advice.label, 'X')
    assert.equal(r.matrix.find((m) => m.publicationNumber === 'CN110123456A').summary.hits, 5)
    assert.ok(r.candidates.some((c) => c.publicationNumber === 'CN110123456A'))
  } finally {
    await mock.close()
  }
})

test('source switch: closing googlePatents prevents search+detail HTTP while openAlex still runs', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: false, epoOps: false, uspto: false, openAlex: true, localCn: false } } })
    const r = await service.review({ file_path: TXT })
    assert.equal(mock.counts.googlePatentsSearch || 0, 0, 'no Google Patents search when switched off')
    assert.equal(mock.counts.googlePatentsDetail || 0, 0, 'no Google Patents detail when switched off')
    assert.ok((mock.counts.openAlex || 0) >= 1, 'openAlex remains active')
    assert.equal(r.privacy.outboundRequests, mock.total())
    assert.equal(r.sourceStatus.googlePatents.status, 'disabled')
    assert.equal(r.sourceStatus.googlePatents.requests, 0)
    assert.match(r.sourceStatus.googlePatents.note, /已关闭/)
    assert.equal(r.matrix.every((m) => !m.detailAvailable), true)
    assert.ok(r.matrix.every((m) => m.features.every((f) => f.status === 'unverified' && f.evidence.length === 0)))
    assert.equal(r.advice.label, 'none')
    assert.ok(r.candidates.length >= 1, 'openAlex NPL candidate still listed')
    assert.equal(r.advice.candidateLabels['NPL:W2000000001'], '未核验')
  } finally {
    await mock.close()
  }
})

test('sources restricted by request still respect global switches', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: ALL_GP_OA } })
    const r = await service.review({ file_path: TXT, sources: ['googlePatents'] })
    assert.equal(mock.counts.openAlex || 0, 0, 'openAlex not selected -> no request')
    assert.equal(r.sourceStatus.openAlex.status, 'disabled')
    assert.match(r.sourceStatus.openAlex.note, /未选择/)
    assert.ok((mock.counts.googlePatentsSearch || 0) >= 1)
  } finally {
    await mock.close()
  }
})

test('source switch: webSearch disabled makes zero web.search calls; enabled uses official service only', async () => {
  const mock = await startMock()
  try {
    const web = fakeWeb()
    const { service: s1 } = makeService({ mock, web, patch: { sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: false, localCn: false } } })
    await s1.review({ file_path: TXT })
    assert.equal(web.calls.length, 0)
    const { dataDir } = { dataDir: tempDir() }
    const { service: s2 } = makeService({ mock, web, dataDir, patch: { sources: { webSearch: true, googlePatents: true, epoOps: false, uspto: false, openAlex: false, localCn: false } } })
    const r = await s2.review({ file_path: TXT })
    assert.equal(web.calls.length, 2, 'standard depth: webSearch runs 2 queries')
    assert.equal(r.sourceStatus.webSearch.status, 'ok')
    assert.ok(web.calls.every((c) => typeof c.query === 'string' && c.query.length > 0))
    // The web query must not contain full claim text.
    assert.equal(web.calls.some((c) => c.query.includes('平均粒径为2μm至8μm')), false)
    assert.equal(mock.total() > 0, true)
  } finally {
    await mock.close()
  }
})

test('publication-number-only review requires cutoff and claims; with cutoff_date it fetches target detail (standard) and runs', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: ALL_GP_OA } })
    const noCutoff = await service.review({ publication_number: 'CN110123456A' })
    assert.ok(noCutoff.needsInput.length >= 1)
    assert.match(noCutoff.needsInput.join('；'), /cutoff/)
    assert.equal(noCutoff.reportDir, null)
    const r = await service.review({ publication_number: 'CN110123456A', cutoff_date: '2021-11-25' })
    assert.equal(r.ok, true)
    assert.ok(r.features.length >= 2, 'target detail claims merged to features')
    assert.ok(r.target.targetDetailFetched)
    assert.equal(r.cutoff.source, 'user')
    assert.ok((mock.counts.googlePatentsDetail || 0) >= 1)
    // Target CN110123456A itself is excluded from candidates; it is not a prior-art candidate against itself.
    assert.equal(r.candidates.some((c) => c.publicationNumber === 'CN110123456A'), false)
  } finally {
    await mock.close()
  }
})

test('patent_compare / patent_report / patent_config via service', async () => {
  const mock = await startMock()
  try {
    const { service } = makeService({ mock, patch: { sources: ALL_GP_OA } })
    const cmp = await service.compare({ file_path: TXT, candidates: ['CN110123456A', 'CN112333444A'] })
    assert.equal(cmp.ok, true)
    assert.equal(cmp.rows.length, 2)
    assert.equal(cmp.rows[0].matrix.summary.hits, 5)
    assert.equal(cmp.rows[1].matrix.summary.hits, 2)
    assert.equal(cmp.advice.label, 'X')
    assert.equal(cmp.advice.candidateLabels.CN110123456A, 'X')
    const r = await service.review({ file_path: TXT, offline: true, out_dir: undefined })
    const list = await service.report({ action: 'list' })
    assert.ok(list.entries.length >= 1)
    const read = await service.report({ action: 'read', case_id: r.runId })
    assert.match(read.reportMd, /## G\./)
    const outDir = tempDir('dsh-patent-export-')
    const exp = await service.report({ action: 'export', report_dir: r.reportDir, format: 'json', out_dir: outDir })
    assert.ok(exp.exported.some((f) => f.endsWith('manifest.json')))
    assert.ok(exp.exported.some((f) => f.endsWith('matrix.json')))
    assert.equal(exp.exported.some((f) => f.endsWith('report.md')), false)
    const expAll = await service.report({ action: 'export', report_dir: r.reportDir, format: 'all', out_dir: tempDir('dsh-patent-export-') })
    assert.ok(expAll.exported.some((f) => f.endsWith('report.md')))
    assert.ok(expAll.exported.some((f) => f.endsWith('candidates.csv')))
  } finally {
    await mock.close()
  }
})
