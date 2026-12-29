import test from 'node:test'
import assert from 'node:assert/strict'

import {
  filterAndRank,
  classifyCandidateDates,
  matchFeature,
  evaluateCandidate,
  detailSections,
  buildAdvice,
  normalizeCandidate,
  normalizeForMatch,
  normalizeTight,
} from '../lib/evidence.js'
import { startMock, makeService, fixturePath } from './helpers/mock.mjs'

const CUTOFF = '2021-11-25'
const FEATURES = [
  { id: 'F1', text: '一种钠离子电池的正极极片', keywords: ['钠离子电池', '正极极片'], keywordsEn: ['sodium ion battery', 'positive electrode sheet'] },
  { id: 'F2', text: '包括集流体和设置在所述集流体至少一侧表面的活性物质层', keywords: ['集流体', '活性物质层'], keywordsEn: [] },
  { id: 'F3', text: '所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂', keywords: ['活性物质层', '钠离子电池正极活性材料', '导电剂', '粘结剂'], keywordsEn: [] },
  { id: 'F4', text: '所述钠离子电池正极活性材料的平均粒径为2μm至8μm', keywords: ['钠离子电池正极活性材料', '平均粒径', '2μm', '8μm'], keywordsEn: [] },
  { id: 'F5', text: '所述活性物质层的单侧厚度为40μm至90μm', keywords: ['活性物质层', '单侧厚度', '40μm', '90μm'], keywordsEn: [] },
]

test('过滤：公开日 ≥ cutoff 剔除；公开日 unknown 单列，不冒充合规现有技术', () => {
  const candidates = [
    { publicationNumber: 'CN100000001A', title: '早于 cutoff', publicationDate: '2019-01-01', applicationDate: '2018-01-01', source: 'seed' },
    // 申请日 = cutoff 或晚于 cutoff，因此不是抵触申请，仅因公开日 ≥ cutoff 被剔除
    { publicationNumber: 'CN100000002A', title: '等于 cutoff 当日公开', publicationDate: CUTOFF, applicationDate: CUTOFF, source: 'seed' },
    { publicationNumber: 'CN100000003A', title: '晚于 cutoff', publicationDate: '2022-01-01', applicationDate: '2022-01-01', source: 'seed' },
    { publicationNumber: 'CN100000004A', title: '无公开日', applicationDate: '2020-01-01', source: 'seed' },
    { publicationNumber: 'CN100000005A', title: '仅公开年', publicationDate: '2020', source: 'seed' },
  ]
  const r = filterAndRank({ candidates, cutoff: CUTOFF, features: FEATURES, coreKeywords: FEATURES.flatMap((f) => f.keywords), primaryClass: 'H01M4/62' })
  assert.deepEqual(r.eligible.map((c) => c.publicationNumber), ['CN100000001A'])
  assert.deepEqual(r.excluded.map((c) => c.publicationNumber).sort(), ['CN100000002A', 'CN100000003A'])
  assert.ok(r.excluded.every((c) => c.reason === 'publication_on_or_after_cutoff' || c.reason === 'publication_on_cutoff_not_prior_art'))
  const eq = r.excluded.find((c) => c.publicationNumber === 'CN100000002A')
  assert.equal(eq.reason, 'publication_on_cutoff_not_prior_art', '公开日 == cutoff 不算现有技术')
  assert.deepEqual(r.undated.map((c) => c.publicationNumber).sort(), ['CN100000004A', 'CN100000005A'])
  assert.ok(r.undated.every((c) => c.dateStatus === 'unknown' && c.score === null && c.note))
  assert.ok(r.undated.every((c) => !r.eligible.some((e) => e.publicationNumber === c.publicationNumber)))
  assert.deepEqual(r.conflictApplications, [])
  assert.deepEqual(r.conflictUnknown, [])
})

test('抵触申请：申请日 < cutoff 且 公开日 ≥ cutoff 单列，不参与现有技术/X-Y', () => {
  const candidates = [
    { publicationNumber: 'CN200000001A', title: '抵触申请', publicationDate: '2022-01-15', applicationDate: '2021-10-01', source: 'seed' },
    { publicationNumber: 'CN200000002A', title: '抵触申请-同日公开', publicationDate: CUTOFF, applicationDate: '2021-01-01', source: 'seed' },
    { publicationNumber: 'CN200000003A', title: '申请日在 cutoff 后', publicationDate: '2022-05-01', applicationDate: '2022-01-01', source: 'seed' },
    { publicationNumber: 'CN200000004A', title: '公开日在 cutoff 前', publicationDate: '2020-05-01', applicationDate: '2019-01-01', source: 'seed' },
    { publicationNumber: 'CN200000005A', title: '缺申请日但公开日晚', publicationDate: '2022-06-01', source: 'seed' },
  ]
  const r = filterAndRank({ candidates, cutoff: CUTOFF, features: FEATURES, coreKeywords: FEATURES.flatMap((f) => f.keywords), primaryClass: 'H01M4/62' })
  assert.deepEqual(r.conflictApplications.map((c) => c.publicationNumber).sort(), ['CN200000001A', 'CN200000002A'])
  assert.ok(r.conflictApplications.every((c) => c.conflictApplication === true && c.score === null && /抵触申请/.test(c.note)))
  assert.deepEqual(r.eligible.map((c) => c.publicationNumber), ['CN200000004A'])
  // 缺申请日的晚公开文献不冒充抵触申请，也不并入现有技术：单列 conflictUnknown
  assert.deepEqual(r.conflictUnknown.map((c) => c.publicationNumber), ['CN200000005A'])
  assert.equal(r.conflictUnknown[0].conflictStatus, 'unknown')
  assert.equal(r.conflictUnknown[0].score, null)
  assert.match(r.conflictUnknown[0].note, /无法判断是否构成抵触申请/)
  assert.ok(!r.conflictApplications.some((c) => c.publicationNumber === 'CN200000005A'))
  assert.ok(!r.excluded.some((c) => c.publicationNumber === 'CN200000005A'))
  assert.ok(!r.eligible.some((c) => c.publicationNumber.startsWith('CN200000001') || c.publicationNumber === 'CN200000002A'))
})

test('同族去重：同号 A/B 与 familyId 合并，保留最早公开，重复项进 duplicates', () => {
  const candidates = [
    { publicationNumber: 'CN110123456B', title: '授权公告', publicationDate: '2019-12-10', applicationDate: '2019-08-13', source: 'googlePatents', familyId: 'F-1' },
    { publicationNumber: 'CN110123456A', title: '申请公开', publicationDate: '2019-08-13', applicationDate: '2019-08-13', source: 'googlePatents', familyId: 'F-1' },
    { publicationNumber: 'CN111222333B', title: 'D2 授权', publicationDate: '2021-01-05', applicationDate: '2020-06-02', source: 'seed', familyId: 'F-D2' },
    { publicationNumber: 'CN111222333A', title: 'D2 公开', publicationDate: '2020-06-02', applicationDate: '2020-06-02', source: 'googlePatents', familyId: 'F-D2' },
    { publicationNumber: 'CN112333444A', title: '独立文献', publicationDate: '2020-12-01', source: 'seed' },
  ]
  const r = filterAndRank({ candidates, cutoff: CUTOFF, features: FEATURES, coreKeywords: FEATURES.flatMap((f) => f.keywords), primaryClass: 'H01M4/62' })
  const eligiblePubs = r.eligible.map((c) => c.publicationNumber)
  assert.equal(eligiblePubs.length, 3)
  assert.ok(eligiblePubs.includes('CN110123456A'), '保留最早公开 CN110123456A')
  assert.ok(!eligiblePubs.includes('CN110123456B'))
  assert.ok(eligiblePubs.includes('CN111222333A'), '保留最早公开 CN111222333A')
  assert.ok(!eligiblePubs.includes('CN111222333B'))
  const kept = r.eligible.find((c) => c.publicationNumber === 'CN110123456A')
  assert.equal(kept.publicationDate, '2019-08-13')
  assert.deepEqual(kept.mergedFrom.map((m) => m.publicationNumber), ['CN110123456B'])
  assert.equal(kept.mergedFrom[0].reason, 'same_family_or_base')
  const dups = r.duplicates.map((d) => `${d.publicationNumber}->${d.mergedInto}`).sort()
  assert.deepEqual(dups, ['CN110123456B->CN110123456A', 'CN111222333B->CN111222333A'])
  // 同号不同源（重复检索命中）按 base 合并
  const r2 = filterAndRank({
    candidates: [
      { publicationNumber: 'CN110123456A', publicationDate: '2019-08-13', source: 'googlePatents' },
      { publicationNumber: 'CN110123456A', publicationDate: '2019-08-13', source: 'seed' },
    ],
    cutoff: CUTOFF,
    features: FEATURES,
  })
  assert.equal(r2.eligible.length, 1)
  assert.equal(r2.duplicates.length, 1)
  assert.equal(r2.eligible[0].source, 'googlePatents', '同族合并优先保留高优先级来源（同时公开日）')
})

test('排序确定性：同输入重复运行顺序一致；按得分/公开日/公开号稳定排序', () => {
  const mk = () => [
    { publicationNumber: 'CN300000003A', title: '钠离子电池 正极极片 集流体 活性物质层 导电剂 粘结剂 平均粒径', publicationDate: '2019-01-01', ipc: ['H01M4/62'], source: 'seed' },
    { publicationNumber: 'CN300000001A', title: '钠离子电池 正极极片 集流体 活性物质层 导电剂 粘结剂 平均粒径', publicationDate: '2019-01-01', ipc: ['H01M4/62'], source: 'seed' },
    { publicationNumber: 'CN300000002A', title: '钠离子电池 正极极片 集流体 活性物质层 导电剂 粘结剂 平均粒径 单侧厚度', publicationDate: '2020-06-01', ipc: ['H01M4/62'], source: 'seed' },
    { publicationNumber: 'CN300000004A', title: '无关文献', publicationDate: '2018-01-01', ipc: ['G06F'], source: 'seed' },
  ]
  const a = filterAndRank({ candidates: mk(), cutoff: CUTOFF, features: FEATURES, coreKeywords: FEATURES.flatMap((f) => f.keywords), primaryClass: 'H01M4/62' })
  const b = filterAndRank({ candidates: mk().reverse(), cutoff: CUTOFF, features: FEATURES, coreKeywords: FEATURES.flatMap((f) => f.keywords), primaryClass: 'H01M4/62' })
  assert.deepEqual(a.eligible.map((c) => c.publicationNumber), b.eligible.map((c) => c.publicationNumber), '输入顺序不影响结果')
  // 得分最高的应排前；同分时按公开日新→旧，再按公开号
  for (let i = 1; i < a.eligible.length; i++) {
    const prev = a.eligible[i - 1]
    const cur = a.eligible[i]
    assert.ok(prev.score >= cur.score)
    if (prev.score === cur.score) {
      const cmp = String(cur.publicationDate || '').localeCompare(String(prev.publicationDate || ''))
      assert.ok(cmp <= 0)
      if (cmp === 0) assert.ok(String(prev.publicationNumber).localeCompare(String(cur.publicationNumber)) <= 0)
    }
  }
  // 分类号/关键词/来源影响得分：同文献在 googlePatents 来源得分更高
  const gp = filterAndRank({ candidates: [{ publicationNumber: 'CN300000001A', title: '钠离子电池 正极极片', publicationDate: '2019-01-01', source: 'googlePatents' }], cutoff: CUTOFF, features: FEATURES, coreKeywords: ['钠离子电池'], primaryClass: 'H01M4/62' })
  const sd = filterAndRank({ candidates: [{ publicationNumber: 'CN300000001A', title: '钠离子电池 正极极片', publicationDate: '2019-01-01', source: 'seed' }], cutoff: CUTOFF, features: FEATURES, coreKeywords: ['钠离子电池'], primaryClass: 'H01M4/62' })
  assert.ok(gp.eligible[0].score > sd.eligible[0].score)
  assert.ok(gp.eligible[0].breakdown.classificationMatch > 0 || gp.eligible[0].breakdown.featureKeywordRecall > 0)
})

test('classifyCandidateDates：日期状态与抵触申请标记', () => {
  const c = classifyCandidateDates(normalizeCandidate({ publicationNumber: 'CN400000001A', publicationDate: '2022-01-01', applicationDate: '2021-01-01' }), CUTOFF)
  assert.equal(c.dateStatus, 'on_or_after')
  assert.equal(c.conflictApplication, true)
  assert.equal(c.priorArtEligible, false)
  const c2 = classifyCandidateDates(normalizeCandidate({ publicationNumber: 'CN400000002A', publicationDate: '2020-01-01', applicationDate: '2021-01-01' }), CUTOFF)
  assert.equal(c2.dateStatus, 'before')
  assert.equal(c2.conflictApplication, false)
  assert.equal(c2.priorArtEligible, true)
  const c3 = classifyCandidateDates(normalizeCandidate({ publicationNumber: 'CN400000003A' }), CUTOFF)
  assert.equal(c3.dateStatus, 'unknown')
  assert.equal(c3.priorArtEligible, false)
})

test('证据匹配：逐字/空白归一化命中 → 摘录+位置+URL+抓取日；未命中不编造', () => {
  const detail = {
    claims: [
      { no: 1, text: '1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为2μm至8μm；所述活性物质层的单侧厚度为40μm至90μm。' },
      { no: 2, text: '2. 根据权利要求1所述的正极极片，其特征在于，所述导电剂包括导电炭黑。' },
    ],
    description: [{ paraNo: '[0001]', text: '本发明属于钠离子电池技术领域。' }],
    abstract: '本发明公开了一种钠离子电池的正极极片。',
    fetchedAt: '2026-12-29T00:00:00.000Z',
  }
  const sections = detailSections(detail)
  assert.equal(sections.filter((s) => s.kind === 'claim').length, 2)
  assert.equal(sections.filter((s) => s.kind === 'description').length, 1)
  assert.equal(sections.filter((s) => s.kind === 'abstract').length, 1)
  const url = 'https://patents.google.com/patent/CN110123456A/zh'
  const fetchedAt = '2026-12-29T00:00:00.000Z'

  // 逐字命中
  const hit = matchFeature(FEATURES[0], sections, { url, fetchedAt })
  assert.equal(hit.status, 'hit')
  assert.equal(hit.evidence[0].kind, 'verbatim')
  assert.equal(hit.evidence[0].claimNo, '1')
  assert.equal(hit.evidence[0].label, '权利要求1')
  assert.ok(hit.evidence[0].quote.includes('一种钠离子电池的正极极片'))
  assert.equal(hit.evidence[0].url, url)
  assert.equal(hit.evidence[0].fetchedAt, fetchedAt)
  assert.equal(hit.evidence[0].matchType, 'verbatim')

  // 空白归一化命中（全角/NFKC 归一化，大小写与字符不变）→ 仍为逐字命中
  const fullWidth = [{ kind: 'claim', label: '权利要求1', claimNo: 1, text: '1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为２μm至８μm；所述活性物质层的单侧厚度为４０μm至９０μm。' }]
  const hitNfkc = matchFeature(FEATURES[3], fullWidth, { url, fetchedAt })
  assert.equal(hitNfkc.status, 'hit')
  assert.equal(hitNfkc.evidence[0].matchType, 'verbatim_normalized_whitespace')
  assert.equal(hitNfkc.evidence[0].grade, 'normalized_whitespace')
  assert.ok(hitNfkc.evidence[0].quote.includes('平均粒径'))
  // 仅“去空白/大小写”归一化后一致：降级为部分（归一化命中，需人工确认），不计入 X/Y
  const spaced = [{ kind: 'claim', label: '权利要求1', claimNo: 1, text: '1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的\n  活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为 2μm 至 8μm；所述活性物质层的单侧厚度为 40μm 至 90μm。' }]
  const hit2 = matchFeature(FEATURES[3], spaced, { url, fetchedAt })
  assert.equal(hit2.status, 'partial')
  assert.equal(hit2.normalizedOnly, true)
  assert.equal(hit2.evidence[0].kind, 'normalized')
  assert.equal(hit2.evidence[0].matchType, 'verbatim_normalized_whitespace_tight')
  assert.equal(hit2.evidence[0].exactSubstring, false)
  assert.ok(hit2.evidence[0].quote.includes('平均粒径'))
  // 大小写差异（英文）同样降级，不参与 X/Y
  const caseOnly = matchFeature({ id: 'FX', text: 'SODIUM ION BATTERY', keywords: ['sodium'] }, [{ kind: 'claim', label: '权利要求1', claimNo: 1, text: 'A sodium ion battery positive electrode' }], { url, fetchedAt })
  assert.equal(caseOnly.status, 'partial')
  assert.equal(caseOnly.evidence[0].matchType, 'verbatim_normalized_case')
  assert.equal(normalizeForMatch('A  B\nC'), 'a b c')
  assert.equal(normalizeTight('A B C'), 'abc')

  // 未命中：不编造证据、不给 excerpt
  const miss = matchFeature({ id: 'F9', text: '所述正极极片还包括设置在活性物质层上的陶瓷涂层', keywords: ['陶瓷涂层'] }, sections, { url, fetchedAt })
  assert.equal(miss.status, 'miss')
  assert.deepEqual(miss.evidence, [])
  assert.equal(miss.evidence.length, 0)

  // 关键词部分重合 → partial，明确不是公开结论
  const partial = matchFeature({ id: 'F8', text: '所述活性物质层的单侧厚度为40μm至90μm且压实密度为3.0g/cm3', keywords: ['活性物质层', '单侧厚度', '40μm', '90μm', '压实密度'], keywordsEn: [] }, sections, { url, fetchedAt })
  assert.equal(partial.status, 'partial')
  assert.equal(partial.evidence[0].kind, 'keyword')
  assert.match(partial.evidence[0].note, /不构成该特征已被公开的结论/)
  assert.ok(partial.keywordCoverage >= 0.5)

  // 未取到原文 → unverified
  const unv = matchFeature(FEATURES[0], [], { url, fetchedAt })
  assert.equal(unv.status, 'unverified')
  assert.deepEqual(unv.evidence, [])
  const evUnv = evaluateCandidate({ candidate: { publicationNumber: 'CN110123456A', url }, detail: { fetchStatus: 'fetch_error', error: '404' }, features: FEATURES, url, fetchedAt })
  assert.equal(evUnv.detailAvailable, false)
  assert.ok(evUnv.features.every((f) => f.status === 'unverified' && f.evidence.length === 0))
  assert.equal(evUnv.features[0].reason, '404')
  assert.equal(evUnv.summary.unverified, 5)
  assert.equal(evUnv.summary.coverage, 0)
})

test('evaluateCandidate + buildAdvice：X（单篇全命中）/ Y（主候选+补缺）/ A / 未核验', () => {
  const fullDetail = {
    claims: [{ no: 1, text: `1. ${FEATURES.map((f) => f.text).join('；')}。` }],
    fetchedAt: '2026-12-29T00:00:00.000Z',
  }
  const full = evaluateCandidate({ candidate: { publicationNumber: 'CN500000001A' }, detail: fullDetail, features: FEATURES, url: 'u1', fetchedAt: fullDetail.fetchedAt })
  assert.equal(full.summary.hits, 5)
  assert.equal(full.summary.fullCoverage, true)
  assert.equal(full.summary.coverage, 1)

  const partialDetail = { claims: [{ no: 1, text: `${FEATURES[0].text}；${FEATURES[1].text}；${FEATURES[2].text}` }], fetchedAt: '2026-12-29T00:00:00.000Z' }
  const partial = evaluateCandidate({ candidate: { publicationNumber: 'CN500000002A' }, detail: partialDetail, features: FEATURES, url: 'u2', fetchedAt: partialDetail.fetchedAt })
  assert.equal(partial.summary.hits, 3)
  assert.equal(partial.summary.coverage, 0.6)

  const backgroundDetail = { claims: [{ no: 1, text: `${FEATURES[0].text}；一种相关装置` }], fetchedAt: '2026-12-29T00:00:00.000Z' }
  const background = evaluateCandidate({ candidate: { publicationNumber: 'CN500000003A' }, detail: backgroundDetail, features: FEATURES, url: 'u3', fetchedAt: backgroundDetail.fetchedAt })

  const unverified = evaluateCandidate({ candidate: { publicationNumber: 'CN500000004A' }, detail: { fetchStatus: 'fetch_error', error: 'cache miss' }, features: FEATURES, url: 'u4' })

  const advice = buildAdvice({ features: FEATURES, matrix: [full, partial, background, unverified] })
  assert.equal(advice.label, 'X')
  assert.deepEqual(advice.xCandidates, ['CN500000001A'])
  assert.equal(advice.candidateLabels['CN500000001A'], 'X')
  assert.equal(advice.candidateLabels['CN500000004A'], '未核验')
  assert.ok(advice.candidateLabels['CN500000003A'] === 'A' || advice.candidateLabels['CN500000003A'] === 'A（补缺）')
  assert.match(advice.note, /不构成新颖性\/创造性法律结论/)

  // 无 X 时：主候选覆盖 ≥50% 且缺失特征可由其他候选逐字补缺 → Y
  // 用关键词互不重叠的特征集，避免补缺候选因关键词部分重合也达到 50%
  const Y_FEATURES = [
    { id: 'F1', text: '一种测试装置', keywords: ['甲组件'], keywordsEn: [] },
    { id: 'F2', text: '包括乙部件', keywords: ['乙部件'], keywordsEn: [] },
    { id: 'F3', text: '包括丙部件', keywords: ['丙部件'], keywordsEn: [] },
    { id: 'F4', text: '包括丁部件', keywords: ['丁部件'], keywordsEn: [] },
    { id: 'F5', text: '包括戊部件', keywords: ['戊部件'], keywordsEn: [] },
  ]
  const yDetail = { claims: [{ no: 1, text: `${Y_FEATURES[0].text}；${Y_FEATURES[1].text}；${Y_FEATURES[2].text}` }], fetchedAt: '2026-12-29T00:00:00.000Z' }
  const yPrimary = evaluateCandidate({ candidate: { publicationNumber: 'CN500000002A' }, detail: yDetail, features: Y_FEATURES, url: 'u2', fetchedAt: yDetail.fetchedAt })
  assert.equal(yPrimary.summary.hits, 3)
  assert.equal(yPrimary.summary.coverage, 0.6)
  const compDetail = { claims: [{ no: 1, text: `${Y_FEATURES[3].text}；${Y_FEATURES[4].text}` }], fetchedAt: '2026-12-29T00:00:00.000Z' }
  const comp = evaluateCandidate({ candidate: { publicationNumber: 'CN500000001A' }, detail: compDetail, features: Y_FEATURES, url: 'u1', fetchedAt: compDetail.fetchedAt })
  assert.equal(comp.summary.hits, 2)
  assert.equal(comp.summary.coverage, 0.4)
  const adviceY = buildAdvice({ features: Y_FEATURES, matrix: [yPrimary, comp] })
  assert.equal(adviceY.label, 'Y')
  assert.equal(adviceY.yCandidates.length, 1)
  assert.equal(adviceY.yCandidates[0].primary, 'CN500000002A')
  assert.deepEqual(adviceY.yCandidates[0].complements.map((c) => c.featureId), ['F4', 'F5'])
  assert.deepEqual(adviceY.yCandidates[0].complements[0].candidates, ['CN500000001A'])
  assert.equal(adviceY.candidateLabels['CN500000001A'], 'A（补缺）')

  // 无 X/Y，仅单特征命中 → A
  const adviceA = buildAdvice({ features: FEATURES, matrix: [background] })
  assert.equal(adviceA.label, 'A')
  assert.deepEqual(adviceA.aCandidates, ['CN500000003A'])

  // 全部未核验 → none，不编造
  const adviceNone = buildAdvice({ features: FEATURES, matrix: [unverified] })
  assert.equal(adviceNone.label, 'none')
  assert.deepEqual(adviceNone.xCandidates, [])
  assert.deepEqual(adviceNone.yCandidates, [])
  assert.match(adviceNone.summary, /未形成 X\/Y\/A|证据不足/)
})

test('patent_compare：输出 特征×候选 对照矩阵（mock 详情，逐字证据/未核验隔离）', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { detailTopN: 3 } })
  const r = await service.compare({ file_path: fixturePath('CN115832199B.txt'), candidates: ['CN110123456A', 'CN112333444A', 'CN999999999A'] })
  assert.equal(r.ok, true)
  assert.equal(r.privacy.mode, 'standard')
  assert.equal(r.features.length, 5)
  assert.equal(r.rows.length, 3)
  const row1 = r.rows.find((x) => x.publicationNumber === 'CN110123456A')
  assert.equal(row1.matrix.summary.hits, 5)
  assert.equal(row1.fetchError, undefined)
  assert.equal(row1.matrix.features[0].status, 'hit')
  assert.ok(row1.matrix.features[0].evidence[0].quote.includes('一种钠离子电池的正极极片'))
  assert.ok(row1.matrix.features[0].evidence[0].url)
  const row2 = r.rows.find((x) => x.publicationNumber === 'CN112333444A')
  assert.equal(row2.matrix.summary.hits, 2)
  // 分池 + 清洗后的关键词：F1/F2/F3 为关键词部分命中（线索），F4/F5 逐字命中
  assert.equal(row2.matrix.summary.partials, 3)
  assert.equal(row2.matrix.summary.keywordPartials, 3)
  assert.equal(row2.matrix.features[1].status, 'partial')
  assert.equal(row2.matrix.features[1].evidence[0].kind, 'keyword')
  const row3 = r.rows.find((x) => x.publicationNumber === 'CN999999999A')
  assert.equal(row3.matrix.detailAvailable, false)
  assert.match(row3.fetchError, /404/)
  assert.ok(row3.matrix.features.every((f) => f.status === 'unverified' && f.evidence.length === 0))
  assert.equal(r.advice.label, 'X')
  assert.deepEqual(r.advice.xCandidates, ['CN110123456A'])
  assert.match(r.note, /未命中\/未核验不等于未公开/)

  // 源关闭：不发请求，全部未核验并说明原因
  await service.config({ action: 'set', patch: { sources: { googlePatents: false } } })
  mock.resetCounts()
  const off = await service.compare({ file_path: fixturePath('CN115832199B.txt'), candidates: ['CN110123456A'] })
  assert.equal(mock.total(), 0)
  assert.match(off.rows[0].fetchError, /设置中关闭/)
  assert.equal(off.rows[0].matrix.detailAvailable, false)
  assert.equal(off.rows[0].matrix.summary.unverified, 5)
})
