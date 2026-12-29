import test from 'node:test'
import assert from 'node:assert/strict'

import { evaluateCandidate, buildAdvice } from '../lib/evidence.js'
import { cellLabel, candidatesCsv, matrixCsv, renderReport, csvCell } from '../lib/report.js'

const FEATURES = [
  { id: 'F1', text: '一种钠离子电池的正极极片', keywords: ['钠离子电池', '正极极片', '电池', '极片'], keywordsEn: ['sodium ion battery', 'positive electrode sheet'] },
  { id: 'F2', text: '包括集流体和活性物质层', keywords: ['集流体', '活性物质层', '表面', '一侧'], keywordsEn: [] },
  { id: 'F3', text: '平均粒径为2μm至8μm', keywords: ['平均粒径', '2μm', '8μm', '粒径范围'], keywordsEn: [] },
  { id: 'F4', text: '所述正极极片还包括陶瓷涂层', keywords: ['陶瓷涂层', '正极极片', '涂层', '附加层', '保护层', '增强层', '耐磨层'], keywordsEn: [] },
]

function makeFixture() {
  const detailA = {
    claims: [{ no: 1, text: '1. 一种用于钠离子电池的正极极片，包括集流体、活性物质层和陶瓷涂层。' }],
    fetchedAt: '2026-12-29T00:00:00.000Z',
  }
  const evA = evaluateCandidate({ candidate: { publicationNumber: 'CN900000001A', title: 'A', source: 'seed' }, detail: detailA, features: FEATURES, url: 'https://patents.google.com/patent/CN900000001A/zh', fetchedAt: detailA.fetchedAt })
  const evB = evaluateCandidate({ candidate: { publicationNumber: 'CN900000002A', source: 'seed' }, detail: { fetchStatus: 'fetch_error', error: 'cache miss' }, features: FEATURES, url: 'https://patents.google.com/patent/CN900000002A/zh' })
  const matrix = [evA, evB]
  const advice = buildAdvice({ features: FEATURES, matrix })
  const candidates = [
    { ...evA, title: 'A', applicant: '申请人', publicationDate: '2020-01-01', applicationDate: '2019-01-01', priorityDate: '2018-12-01', score: 50, coverage: evA.summary.coverage, hits: evA.summary.hits, partials: evA.summary.partials, keywordPartials: evA.summary.keywordPartials, verbatimCoverage: evA.summary.verbatimCoverage, keywordCoverageAvg: evA.summary.keywordCoverageAvg, adviceLabel: advice.candidateLabels['CN900000001A'] || '—', dateStatus: 'before', independentClaimNo: 1 },
    { ...evB, title: 'B', applicant: '申请人B', publicationDate: '2020-02-01', score: 30, coverage: evB.summary.coverage, hits: evB.summary.hits, partials: evB.summary.partials, adviceLabel: '未核验', dateStatus: 'before', independentClaimNo: 1 },
  ]
  return { evA, evB, matrix, advice, candidates }
}

function makeCtx({ matrix, advice, candidates }) {
  return {
    runId: 'run-report-test',
    generatedAt: '2026-12-29T00:00:00.000Z',
    target: { publicationNumber: 'CN122885145A', title: '一种测试专利', independentClaimNo: 1, dependentClaimCount: 2, source: 'file', fileName: 'x.txt', bytes: 10, sha256: 'abc' },
    cutoff: { date: '2026-01-01', source: 'application' },
    dateContext: { applicationDate: '2026-01-01', applicationDateSource: 'application', country: 'CN' },
    privacy: { mode: 'standard', localOnly: false, reasons: ['test'], outboundRequests: 0, audit: [] },
    features: FEATURES,
    featuresSource: 'rule',
    queriesBundle: { queries: [{ id: 'Q1', label: '全要素检索式', text: '钠离子电池 正极极片', language: 'zh', classification: [] }] },
    sourceStatus: { googlePatents: { enabled: true, status: 'ok', requests: 1, hits: 1, durationMs: 5, note: '' } },
    queriesExecuted: [{ queryId: 'Q1', source: 'googlePatents', status: 'ok', hits: 1 }],
    candidates,
    conflictApplications: [],
    conflictUnknown: [],
    undated: [],
    excluded: [],
    duplicates: [],
    matrix,
    advice,
    manifest: { files: { 'report.md': 'report.md' } },
    timings: {},
    warnings: [],
    needsInput: [],
  }
}

test('cellLabel：命中/归一化部分/关键词部分/未命中线索/未核验；miss 关键词覆盖显示 matched/total', () => {
  const kd = (matched, total, matchedKeywords, missingKeywords) => ({ matched, total, coverage: total ? matched / total : 0, pool: 'zh', matchedKeywords, missingKeywords })
  assert.equal(cellLabel({ status: 'hit', evidence: [{ claimNo: '1', grade: 'exact' }] }), '命中（权1）')
  assert.equal(cellLabel({ status: 'hit', evidence: [{ paraNo: '[0001]', grade: 'normalized_whitespace' }] }), '命中（[0001]，NFKC/空白归一化）')
  assert.equal(cellLabel({ status: 'partial', evidence: [{ kind: 'normalized' }], keywordCoverage: 0, keywordDetail: kd(0, 0, [], []) }), '部分（归一化命中，需人工确认）')
  assert.equal(
    cellLabel({ status: 'partial', evidence: [{ kind: 'keyword' }], keywordCoverage: 0.75, keywordDetail: kd(3, 4, ['词1', '词2', '词3'], ['词4']) }),
    '部分（关键词 75%，3/4：词1、词2 等3个）',
  )
  assert.equal(
    cellLabel({ status: 'partial', evidence: [{ kind: 'keyword' }], keywordCoverage: 0.75, keywordDetail: kd(3, 4, ['词1', '词2'], ['词3', '词4']) }),
    '部分（关键词 75%，3/4：词1、词2）',
  )
  assert.equal(
    cellLabel({ status: 'miss', evidence: [], keywordCoverage: 3 / 7, keywordDetail: kd(3, 7, ['甲', '乙', '丙'], ['丁', '戊', '己', '庚']) }),
    '未命中（关键词 43%，3/7）',
  )
  assert.equal(cellLabel({ status: 'miss', evidence: [], keywordCoverage: 0, keywordDetail: kd(0, 4, [], ['a', 'b', 'c', 'd']) }), '未命中')
  assert.equal(cellLabel({ status: 'unverified', evidence: [] }), '未核验')
  assert.equal(cellLabel(null), '未核验')
  // 旧数据（无 keywordDetail）兼容：只显示百分比
  assert.equal(cellLabel({ status: 'miss', evidence: [], keywordCoverage: 0.5, matchedKeywords: ['a', 'b'] }), '未命中（关键词 50%）')
  assert.equal(cellLabel({ status: 'partial', evidence: [{ kind: 'keyword' }], keywordCoverage: 0.5, matchedKeywords: ['a'] }), '部分（关键词 50%）')
})

test('renderReport：C.2 线索标签、汇总行拆示、图例、C.2b 关键词线索与 advice 文案', () => {
  const fx = makeFixture()
  assert.equal(fx.evA.features[0].status, 'partial')
  assert.equal(fx.evA.features[1].status, 'partial')
  assert.equal(fx.evA.features[2].status, 'miss')
  assert.equal(fx.evA.features[3].status, 'miss')
  assert.equal(fx.evA.features[3].keywordDetail.matched, 3)
  assert.equal(fx.evA.features[3].keywordDetail.total, 7)
  assert.equal(fx.evA.summary.hits, 0)
  assert.equal(fx.evA.summary.keywordPartials, 2)
  assert.equal(fx.evA.summary.keywordCoverageMax, 1)
  assert.equal(fx.evA.summary.keywordCoverageAvg, 0.48)
  assert.equal(fx.advice.label, 'none')

  const ctx = makeCtx(fx)
  const md = renderReport(ctx)

  // 图例：关键词部分命中仅为线索，不构成公开；分池说明
  assert.ok(md.includes('关键词部分命中仅为线索，不构成公开'))
  assert.ok(md.includes('关键词按候选正文语言分池'))
  assert.ok(md.includes('不计入 X/Y 的逐字覆盖率与 50% 门槛'))
  // C.2 单元格
  assert.ok(md.includes('未命中（关键词 43%，3/7）'))
  assert.ok(md.includes('部分（关键词 100%，4/4：钠离子电池、正极极片 等4个）'))
  assert.ok(md.includes('部分（关键词 50%，2/4：集流体、活性物质层）'))
  assert.ok(md.includes('未命中 |'), '0 覆盖的 miss 仍显示「未命中」')
  // 汇总行拆示逐字覆盖率/关键词线索覆盖率/未核验数
  assert.ok(md.includes('逐字覆盖 0%（0/4）'))
  assert.ok(md.includes('关键词线索 最高 100% / 平均 48%（关键词部分 2 项，不计入 X/Y）'))
  assert.ok(md.includes('未核验 0；已对照 4/4'))
  assert.ok(md.includes('未核验 4；已对照 0/4'))
  // C.2b
  assert.ok(md.includes('### C.2b 关键词线索（非公开结论；不计入 X/Y；按候选语言分池）'))
  assert.ok(md.includes('F1：关键词覆盖 100%（4/4，zh 池；状态=partial）；命中词：钠离子电池、正极极片、电池、极片；未命中词：无'))
  assert.ok(md.includes('F4：关键词覆盖 43%（3/7，zh 池；状态=miss）；命中词：陶瓷涂层、正极极片、涂层；未命中词：附加层、保护层、增强层、耐磨层'))
  assert.ok(md.includes('关键词部分/未命中不等于公开或未公开'))
  // advice.summary 区分已对照/未取到
  assert.ok(md.includes('已对照 1 篇全文（0 逐字命中，最高关键词线索覆盖 100%）'))
  assert.ok(md.includes('未取到原文/未做详情对照 1 篇'))
  assert.ok(!md.includes('undefined'))
  assert.ok(!md.includes('NaN'))
})

test('renderReport 兼容旧 ctx：缺新 summary/advice/keywordDetail 字段不报错、不出现 undefined/NaN', () => {
  const fx = makeFixture()
  const ctx = makeCtx(fx)
  const legacy = JSON.parse(JSON.stringify(ctx))
  for (const m of legacy.matrix) {
    for (const k of ['keywordPartials', 'verbatimMisses', 'comparedCount', 'verbatimCoverage', 'keywordCoverageMax', 'keywordCoverageAvg', 'keywordCoverageMaxFeatureId']) delete m.summary[k]
    for (const f of m.features) {
      delete f.keywordDetail
      delete f.keywordSection
      delete f.keywordLanguage
      delete f.missingKeywords
    }
  }
  for (const k of ['comparedCount', 'unverifiedCount']) delete legacy.advice[k]
  const md = renderReport(legacy)
  assert.ok(md.includes('## C. 特征×证据矩阵'))
  assert.ok(md.includes('未命中（关键词 43%）'), '旧数据无 keywordDetail 时降级只显示百分比')
  assert.ok(md.includes('关键词线索 最高 100%'), '旧 summary 缺字段时由 features 回推')
  assert.ok(md.includes('逐字覆盖 0%（0/4）'))
  assert.ok(!md.includes('undefined'))
  assert.ok(!md.includes('NaN'))
})

test('candidatesCsv：追加列、旧列保持、转义与公式注入防护', () => {
  assert.equal(csvCell('=1+1'), `"'=1+1"`)
  assert.equal(csvCell('+cmd'), `"'+cmd"`)
  assert.equal(csvCell('-x'), `"'-x"`)
  assert.equal(csvCell('@SUM(A1)'), `"'@SUM(A1)"`)
  assert.equal(csvCell('a"b\nc'), `"a""b c"`)

  const cands = [
    {
      publicationNumber: 'CN900000001A', title: '=HYPERLINK("http://evil","x")', applicant: '申请人A', publicationDate: '2020-01-01', source: 'seed', score: 50,
      coverage: 0.7, hits: 2, partials: 1, adviceLabel: 'A', dateStatus: 'before', url: 'https://x/?a=1&b=2',
      detailAvailable: true, detailOrigin: 'seed', fetchReason: '=cmd|"x"', keywordPartials: 1, verbatimCoverage: 0.4, keywordCoverageAvg: 0.78,
      matchedKeywords: ['=危险', '+x'], independentClaimNo: 1,
    },
    { publicationNumber: 'CN900000002A', title: 'B', source: 'seed', coverage: 0, hits: 0, partials: 0, adviceLabel: '未核验', dateStatus: 'before' },
  ]
  const csv = candidatesCsv(cands).trim().split('\n')
  assert.equal(csv.length, 3)
  assert.deepEqual(csv[0].split(','), [
    'rank', 'publicationNumber', 'title', 'applicant', 'publicationDate', 'applicationDate', 'priorityDate',
    'source', 'score', 'coverage', 'hits', 'partials', 'adviceLabel', 'dateStatus', 'url',
    'detailAvailable', 'detailOrigin', 'fetchReason', 'hits', 'partials', 'keywordPartials', 'verbatimCoverage',
    'keywordCoverageAvg', 'matchedKeywords', 'independentClaimNo',
  ])
  assert.ok(csv[1].startsWith('1,"CN900000001A","\'=HYPERLINK(""http://evil"",""x"")"'))
  assert.ok(csv[1].includes(',true,"seed","\'=cmd|""x""",2,1,1,0.4,0.78,"\'=危险;+x",1'))
  // 旧候选对象：新列留空，不出现 undefined
  assert.ok(csv[2].includes('"before","",,"","",0,0,,0,,"",'))
  assert.ok(!csv.join('\n').includes('undefined'))
  assert.equal(candidatesCsv([]).trim(), csv[0])
})

test('matrixCsv：每候选×特征一行，列头/覆盖率/位置/摘录/URL 与公式注入防护', () => {
  const matrix = [
    {
      publicationNumber: 'CN900000001A',
      detailUrl: 'https://patents.google.com/patent/CN900000001A/zh',
      features: [
        { featureId: 'F1', status: 'hit', keywordCoverage: 1, matchedKeywords: ['钠离子电池', '正极极片'], missingKeywords: [], evidence: [{ claimNo: '1', paraNo: undefined, quote: '一种钠离子电池的正极极片，含"引号"\n换行', url: 'https://patents.google.com/patent/CN900000001A/zh' }] },
        { featureId: 'F2', status: 'miss', keywordCoverage: 0.43, matchedKeywords: ['=危险', '+词2'], missingKeywords: ['词3', '词4'], evidence: [] },
        { featureId: 'F3', status: 'unverified', keywordCoverage: 0, matchedKeywords: [], missingKeywords: [], evidence: [] },
      ],
    },
    { recordId: 'NPL:paper-1', features: [{ featureId: 'F1', status: 'miss', keywordCoverage: 0.5, matchedKeywords: ['a'], missingKeywords: ['b'], evidence: [] }] },
  ]
  const rows = matrixCsv(matrix).trim().split('\n')
  assert.equal(rows[0], 'candidate,featureId,status,coverage,matchedKeywords,claimNo,paraNo,quote,url')
  assert.equal(rows.length, 1 + 3 + 1)
  assert.ok(rows[1].includes('"CN900000001A","F1","hit","1","钠离子电池;正极极片","1","","一种钠离子电池的正极极片，含""引号"" 换行","https://patents.google.com/patent/CN900000001A/zh"'))
  assert.ok(rows[2].includes('"CN900000001A","F2","miss","0.43","\'=危险;+词2","","","","https://patents.google.com/patent/CN900000001A/zh"'))
  assert.ok(rows[3].includes('"F3","unverified","0","","","","","https://patents.google.com/patent/CN900000001A/zh"'))
  assert.ok(rows[4].startsWith('"NPL:paper-1","F1","miss","0.5","a","","","",""'))
  assert.equal(matrixCsv([]), 'candidate,featureId,status,coverage,matchedKeywords,claimNo,paraNo,quote,url\n')
})
