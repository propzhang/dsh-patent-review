import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { startMock, makeService, fixturePath } from './helpers/mock.mjs'

const TXT = fixturePath('CN115832199B.txt')
const ALL_GP_OA = { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: true, localCn: false }

test('v0.1.2 review: multi independent claims are surfaced in target/manifest/warnings/report', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: ALL_GP_OA } })
  const r = await service.review({ file_path: TXT })
  assert.ok(r.target.independentClaimCount >= 2, 'fixture has multiple independent claims')
  assert.equal(r.target.independentClaims.length, r.target.independentClaimCount)
  assert.deepEqual(r.target.analyzedClaimNos, [r.target.independentClaimNo])
  assert.equal(r.target.unanalyzedIndependentClaims.length, r.target.independentClaimCount - 1)
  assert.ok(r.target.unanalyzedIndependentClaims.every((n) => !r.target.analyzedClaimNos.includes(n)))
  const warn = r.warnings.find((w) => w.includes('独立权利要求') && w.includes('未自动分析'))
  assert.ok(warn, 'multi-independent warning present')
  assert.match(warn, new RegExp(String(r.target.independentClaimCount)))
  const md = fs.readFileSync(r.reportPath, 'utf8')
  assert.match(md, /多独立权利要求提示/)
  assert.match(md, new RegExp(r.target.unanalyzedIndependentClaims.join('、')))
  // manifest keeps manual/auto keyword provenance
  assert.ok(r.manifest.features.every((f) => Array.isArray(f.keywords))) // mapped fields survive
  assert.ok(r.files.includes('matrix.csv'))
  assert.ok(r.manifest.files['matrix.csv'])
  assert.ok(fs.existsSync(path.join(r.reportDir, 'matrix.csv')))
})

test('v0.1.2 report: keyword clues are shown separately from verbatim coverage; matrix.csv rows match matrix', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: ALL_GP_OA } })
  const r = await service.review({ file_path: TXT })
  const md = fs.readFileSync(r.reportPath, 'utf8')
  assert.match(md, /### C\.2b 关键词线索/)
  assert.match(md, /非公开结论/)
  assert.equal(/undefined|NaN/.test(md), false, 'report has no undefined/NaN')
  // X/Y remain verbatim-only: this fixture's X candidate must still be X.
  assert.equal(r.advice.label, 'X')
  assert.equal(r.advice.xCandidates[0], 'CN110123456A')

  const matrixCsv = fs.readFileSync(path.join(r.reportDir, 'matrix.csv'), 'utf8').trim().split(/\r?\n/)
  const expectedRows = 1 + r.matrix.reduce((n, m) => n + m.features.length, 0)
  assert.equal(matrixCsv.length, expectedRows, 'matrix.csv has one row per candidate x feature')
  assert.equal(matrixCsv[0], 'candidate,featureId,status,coverage,matchedKeywords,claimNo,paraNo,quote,url')

  const candCsv = fs.readFileSync(path.join(r.reportDir, 'candidates.csv'), 'utf8').trim().split(/\r?\n/)
  const head = candCsv[0].split(',')
  for (const col of ['detailAvailable', 'detailOrigin', 'fetchReason', 'keywordPartials', 'verbatimCoverage', 'keywordCoverageAvg', 'independentClaimNo']) {
    assert.ok(head.includes(col), 'candidates.csv includes ' + col)
  }
})

test('v0.1.2 review: a lower-scored candidate with seed full text gets the only detail slot (tier0 first, zero fetch)', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: ALL_GP_OA, detailTopN: 8 } })
  const seed = {
    publicationNumber: 'CN112333444A',
    title: 'seed 全文候选',
    publicationDate: '2021-01-01',
    source: 'seed',
    claims: [{ no: 1, text: '所述钠离子电池正极活性材料的平均粒径为2μm至8μm' }],
  }
  const r = await service.review({ file_path: TXT, seed_hits: [seed], detail_top_n: 1 })
  assert.equal(r.matrix.length, 1)
  assert.equal(r.matrix[0].publicationNumber, 'CN112333444A')
  assert.equal(r.matrix[0].detailAvailable, true)
  assert.equal(r.matrix[0].summary.hits, 1)
  assert.equal(mock.counts.googlePatentsDetail || 0, 0, 'seed full text is reused without fetching Google detail')
})

test('v0.1.2 review: failed detail fetch falls back to the next candidate within the 2N candidate-attempt cap', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: ALL_GP_OA, detailTopN: 8 } })
  mock.failNext.googlePatentsDetail = { times: 3, status: 500, body: 'mock detail failure' }
  const r = await service.review({ file_path: TXT, detail_top_n: 1 })
  assert.ok(r.matrix.length >= 2, 'failed candidate retained + fallback candidate attempted')
  assert.ok(r.matrix.some((m) => m.detailAvailable === false), 'failed fetch recorded as unverified, not fabricated')
  assert.ok(r.matrix.some((m) => m.detailAvailable === true), 'next candidate fetched successfully')
  assert.ok((mock.counts.googlePatentsDetail || 0) >= 4, 'first candidate retried, then fallback fetched')
  // outbound count stays consistent with real mock HTTP
  assert.equal(r.privacy.outboundRequests, mock.total())
})
