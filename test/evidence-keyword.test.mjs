import test from 'node:test'
import assert from 'node:assert/strict'

import {
  matchFeature,
  evaluateCandidate,
  buildAdvice,
  detailTierOf,
  sectionLanguage,
  selectKeywordPool,
} from '../lib/evidence.js'

const F = (id, text, keywords, keywordsEn = []) => ({ id, text, keywords, keywordsEn })

test('关键词分池：中文候选只比中文池，英文候选只比英文池，缺池回退，不取并集分母', () => {
  const feature = F('F1', '一种钠离子电池的正极极片', ['钠离子电池', '正极极片'], ['sodium ion battery', 'positive electrode sheet'])
  const zhSections = [{ kind: 'claim', claimNo: 1, label: '权利要求1', text: '一种用于钠离子电池的正极极片及其制备方法' }]
  const zh = matchFeature(feature, zhSections)
  assert.equal(zh.keywordDetail.pool, 'zh')
  assert.equal(zh.keywordDetail.total, 2)
  assert.equal(zh.keywordDetail.matched, 2)
  assert.equal(zh.keywordCoverage, 1)
  assert.deepEqual(zh.keywordDetail.matchedKeywords, ['钠离子电池', '正极极片'])
  assert.deepEqual(zh.keywordDetail.missingKeywords, [])

  // 英文候选只比英文池（若与中文池合并分母会变成 2/4=0.5）
  const enSections = [{ kind: 'claim', claimNo: 1, label: 'Claim 1', text: 'A sodium ion battery positive electrode sheet and a method of making the same' }]
  const en = matchFeature(feature, enSections)
  assert.equal(en.keywordDetail.pool, 'en')
  assert.equal(en.keywordDetail.total, 2)
  assert.equal(en.keywordDetail.matched, 2)
  assert.equal(en.keywordCoverage, 1)
  assert.deepEqual(en.keywordDetail.matchedKeywords, ['sodium ion battery', 'positive electrode sheet'])
  assert.deepEqual(en.keywordDetail.missingKeywords, [])

  // 中文候选只命中 1 个中文词 → 1/2=0.5（不能被英文池稀释成 1/4）
  const zhHalf = [{ kind: 'claim', claimNo: 1, text: '一种钠离子电池及其制备方法' }]
  const h = matchFeature(feature, zhHalf)
  assert.equal(h.keywordDetail.pool, 'zh')
  assert.equal(h.keywordDetail.matched, 1)
  assert.equal(h.keywordDetail.total, 2)
  assert.equal(h.keywordCoverage, 0.5)
  assert.deepEqual(h.keywordDetail.missingKeywords, ['正极极片'])
  assert.equal(h.status, 'miss', '1 个关键词命中不满足 ≥2 门槛')

  // 英文候选缺英文池：回退使用唯一非空的中文池
  const zhOnly = F('F2', '包括集流体和活性物质层', ['集流体', '活性物质层'], [])
  const enFallback = matchFeature(zhOnly, enSections)
  assert.equal(enFallback.keywordDetail.pool, 'zh')
  assert.equal(enFallback.keywordDetail.total, 2)
  assert.equal(enFallback.keywordDetail.matched, 0)

  // 中文候选缺中文池：回退英文池
  const enOnly = F('F3', 'sodium ion battery', [], ['sodium ion battery'])
  const zhFallback = matchFeature(enOnly, zhHalf)
  assert.equal(zhFallback.keywordDetail.pool, 'en')
  assert.equal(zhFallback.keywordDetail.total, 1)
  assert.equal(zhFallback.keywordCoverage, 0)

  // 两池皆空：total=0、pool='none'，不产生 NaN
  const none = matchFeature(F('F4', '没有任何关键词', [], []), zhSections)
  assert.deepEqual(none.keywordDetail, { matched: 0, total: 0, coverage: 0, pool: 'none', matchedKeywords: [], missingKeywords: [] })

  assert.equal(sectionLanguage('一种钠离子电池正极极片2μm'), 'zh')
  assert.equal(sectionLanguage('A sodium ion battery'), 'en')
  assert.equal(selectKeywordPool(feature, 'en').name, 'en')
  assert.equal(selectKeywordPool(zhOnly, 'en').name, 'zh')
})

test('partial 门槛：默认 ≥2 命中且覆盖率 ≥50%（可配置）；F2/F7 3/4=0.75 仅关键词线索', () => {
  const featureF2 = F('F2', '基于所述规章制度文件，获取关系信息并生成血缘关系图', ['规章制度文件', '关系类型', '上位制度', '下位细则'])
  const sectionF2 = [{ kind: 'claim', claimNo: 1, text: '一种方法，基于规章制度文件生成文件元数据，上位制度与下位细则用于校验。' }]
  const f2 = matchFeature(featureF2, sectionF2)
  assert.equal(f2.status, 'partial')
  assert.equal(f2.keywordCoverage, 0.75)
  assert.equal(f2.keywordDetail.matched, 3)
  assert.equal(f2.keywordDetail.total, 4)
  assert.equal(f2.keywordDetail.coverage, 0.75)
  assert.deepEqual(f2.keywordDetail.matchedKeywords, ['规章制度文件', '上位制度', '下位细则'])
  assert.deepEqual(f2.keywordDetail.missingKeywords, ['关系类型'])
  assert.equal(f2.evidence[0].kind, 'keyword')
  assert.equal(f2.evidence[0].matchType, 'keyword_overlap')
  assert.match(f2.evidence[0].note, /不构成该特征已被公开的结论/)
  assert.equal(f2.evidence[0].keywordCoverage, 0.75)
  assert.deepEqual(f2.evidence[0].matchedKeywords, ['规章制度文件', '上位制度', '下位细则'])

  const featureF7 = F('F7', '基于所述问答指令，生成查询状态对象', ['问答指令', '查询状态对象', '目标时间', '用户'])
  const sectionF7 = [{ kind: 'claim', claimNo: 1, text: '接收问答指令并确定目标时间和用户，据此召回候选文件。' }]
  const f7 = matchFeature(featureF7, sectionF7)
  assert.equal(f7.status, 'partial')
  assert.equal(f7.keywordCoverage, 0.75)
  assert.equal(f7.keywordDetail.matched, 3)
  assert.equal(f7.keywordDetail.total, 4)
  assert.deepEqual(f7.keywordDetail.missingKeywords, ['查询状态对象'])

  // 1 个命中即便 100% 覆盖也不 partial
  const one = matchFeature(F('FX', '某特征', ['甲词']), [{ kind: 'claim', claimNo: 1, text: '甲词出现在这里' }])
  assert.equal(one.status, 'miss')
  assert.equal(one.keywordCoverage, 1)
  assert.deepEqual(one.matchedKeywords, ['甲词'])
  assert.deepEqual(one.evidence, [])

  // 2 命中但 2/5=0.4 <50% → miss，且 miss 仍保留覆盖率/matched/missing
  const low = matchFeature(F('FY', '某特征', ['甲词', '乙词', '丙词', '丁词', '戊词']), [{ kind: 'claim', claimNo: 1, text: '甲词与乙词' }])
  assert.equal(low.status, 'miss')
  assert.equal(low.keywordCoverage, 0.4)
  assert.equal(low.keywordDetail.matched, 2)
  assert.equal(low.keywordDetail.total, 5)
  assert.deepEqual(low.keywordDetail.matchedKeywords, ['甲词', '乙词'])
  assert.deepEqual(low.keywordDetail.missingKeywords, ['丙词', '丁词', '戊词'])
  assert.deepEqual(low.matchedKeywords, ['甲词', '乙词'])
  assert.deepEqual(low.missingKeywords, ['丙词', '丁词', '戊词'])
  assert.equal(low.evidence.length, 0)

  // 门槛可配置：放宽覆盖率到 0.4 即 partial
  const custom = matchFeature(F('FY', '某特征', ['甲词', '乙词', '丙词', '丁词', '戊词']), [{ kind: 'claim', claimNo: 1, text: '甲词与乙词' }], { minKeywordCoverage: 0.4 })
  assert.equal(custom.status, 'partial')
  assert.equal(custom.keywordCoverage, 0.4)

  // 3/5=0.6 满足默认门槛 → partial
  const ok = matchFeature(F('FZ', '某特征', ['甲词', '乙词', '丙词', '丁词', '戊词']), [{ kind: 'claim', claimNo: 1, text: '甲词、乙词和丙词' }])
  assert.equal(ok.status, 'partial')
  assert.equal(ok.keywordCoverage, 0.6)

  // evaluateCandidate 透传门槛配置
  const evCustom = evaluateCandidate({
    candidate: { publicationNumber: 'CN810000001A' },
    detail: { claims: [{ no: 1, text: '甲词与乙词' }] },
    features: [F('FY', '某特征', ['甲词', '乙词', '丙词', '丁词', '戊词'])],
    minKeywordCoverage: 0.4,
  })
  assert.equal(evCustom.features[0].status, 'partial')
  assert.equal(evCustom.summary.keywordPartials, 1)
})

test('partial 仅为线索：不进入 X/Y 逐字覆盖率/50% 门槛，也不单独触发 A；summary/advice 区分已对照与未取到', () => {
  const features = [
    F('F1', '一种甲方法', ['甲组件', '甲线索']),
    F('F2', '包括乙部件', ['乙部件', '乙线索']),
    F('F3', '包括丙部件', ['丙部件', '丙线索']),
    F('F4', '包括丁部件', ['丁部件', '丁线索']),
    F('F5', '包括戊部件', ['戊部件', '戊线索']),
    F('F6', '包括己部件', ['己部件', '己线索']),
  ]
  // 全部 6 项仅关键词部分命中（每项 2/2=1），0 逐字命中
  const allKwText = features.map((f) => `${f.keywords[0]}、${f.keywords[1]}`).join('；')
  const evAllPartial = evaluateCandidate({
    candidate: { publicationNumber: 'CN800000001A' },
    detail: { claims: [{ no: 1, text: allKwText }] },
    features,
    url: 'u',
  })
  assert.equal(evAllPartial.summary.hits, 0)
  assert.equal(evAllPartial.summary.partials, 6)
  assert.equal(evAllPartial.summary.keywordPartials, 6)
  assert.equal(evAllPartial.summary.normalizedOnly, 0)
  assert.equal(evAllPartial.summary.misses, 0)
  assert.equal(evAllPartial.summary.verbatimMisses, 6)
  assert.equal(evAllPartial.summary.comparedCount, 6)
  assert.equal(evAllPartial.summary.unverified, 0)
  assert.equal(evAllPartial.summary.hitCoverage, 0)
  assert.equal(evAllPartial.summary.verbatimCoverage, 0)
  assert.equal(evAllPartial.summary.keywordCoverageMax, 1)
  assert.equal(evAllPartial.summary.keywordCoverageAvg, 1)
  assert.equal(evAllPartial.summary.coverage, 0.5, '兼容旧字段：加权 coverage 仍保留但仅供展示')
  assert.equal(evAllPartial.summary.fullCoverage, false)

  const advice = buildAdvice({ features, matrix: [evAllPartial] })
  assert.equal(advice.label, 'none', '关键词 partial 不得触发 A/X/Y')
  assert.deepEqual(advice.aCandidates, [])
  assert.deepEqual(advice.xCandidates, [])
  assert.deepEqual(advice.yCandidates, [])
  assert.equal(advice.candidateLabels['CN800000001A'], '—')
  assert.match(advice.summary, /未形成 X\/Y\/A/)
  assert.match(advice.summary, /已对照 1 篇全文（0 逐字命中，最高关键词线索覆盖 100%/)
  assert.match(advice.summary, /未取到原文[^0-9]*0 篇/)

  // 未取到原文：单列「未取到原文 1 篇」，不冒充已对照
  const unv = evaluateCandidate({
    candidate: { publicationNumber: 'CN800000002A' },
    detail: { fetchStatus: 'fetch_error', error: '404' },
    features,
    url: 'u',
  })
  assert.equal(unv.summary.unverified, 6)
  assert.equal(unv.summary.comparedCount, 0)
  assert.equal(unv.summary.keywordCoverageMax, 0)
  assert.equal(unv.summary.keywordCoverageAvg, 0)
  const adviceU = buildAdvice({ features, matrix: [unv] })
  assert.equal(adviceU.label, 'none')
  assert.match(adviceU.summary, /未取到原文[^0-9]*1 篇/)
  assert.match(adviceU.summary, /未形成 X\/Y\/A|证据不足/)

  // 3 逐字 + 3 关键词 partial：hitCoverage=0.5 可 Y；2 逐字 + 4 partial 时加权 coverage 0.67 但 hitCoverage 0.33 → 不得 Y
  const semi = features.map((f, i) => ({ ...f, keywords: [`甲${i}词`, `乙${i}线索`] }))
  const partialExtra = semi.slice(2).map((f) => `${f.keywords[0]}、${f.keywords[1]}`).join('；')
  const primary2 = evaluateCandidate({
    candidate: { publicationNumber: 'CN800000003A' },
    detail: { claims: [{ no: 1, text: `${semi[0].text}；${semi[1].text}；${partialExtra}` }] },
    features: semi,
    url: 'u',
  })
  assert.equal(primary2.summary.hits, 2)
  assert.equal(primary2.summary.partials, 4)
  assert.equal(primary2.summary.hitCoverage, 0.33)
  assert.equal(primary2.summary.coverage, 0.67, '旧加权 coverage 含 partial')
  const helper2 = evaluateCandidate({
    candidate: { publicationNumber: 'CN800000004A' },
    detail: { claims: [{ no: 1, text: semi.slice(2).map((f) => f.text).join('；') }] },
    features: semi,
    url: 'u',
  })
  assert.equal(helper2.summary.hits, 4)
  const advice2 = buildAdvice({ features: semi, matrix: [primary2, helper2] })
  assert.equal(advice2.yCandidates.length, 0, 'partial 不计入 50% 逐字门槛')
  assert.equal(advice2.label, 'A', '有逐字命中（≥1）→ 仅 A 背景候选，不形成 X/Y')
  assert.ok(advice2.aCandidates.includes('CN800000003A'))
  assert.equal(advice2.candidateLabels['CN800000003A'], 'A')

  // 恰好 3/6 逐字 + 3 partial：hitCoverage 0.5 且核心命中、缺失由 helper 补缺 → Y
  const primary3 = evaluateCandidate({
    candidate: { publicationNumber: 'CN800000005A' },
    detail: { claims: [{ no: 1, text: semi.slice(0, 3).map((f) => f.text).join('；') }] },
    features: semi,
    url: 'u',
  })
  assert.equal(primary3.summary.hits, 3)
  assert.equal(primary3.summary.hitCoverage, 0.5)
  const advice3 = buildAdvice({ features: semi, matrix: [primary3, helper2] })
  assert.equal(advice3.label, 'Y')
  assert.equal(advice3.yCandidates[0].primary, 'CN800000005A')
  assert.equal(advice3.yCandidates[0].primaryCoverage, 0.5)
  assert.deepEqual(advice3.yCandidates[0].complements.map((c) => c.featureId), ['F4', 'F5', 'F6'])
})

test('detailTierOf：0=seed 全文、1=可抓 google 公开号、2=不可抓（NPL/无公开号/源关闭）', () => {
  assert.equal(detailTierOf({ publicationNumber: 'CN121052366A', claims: [{ no: 1, text: '1. 一种方法' }] }), 0)
  assert.equal(detailTierOf({ publicationNumber: 'CN121052366A', descriptionText: '说明书正文' }), 0)
  assert.equal(detailTierOf({ publicationNumber: 'CN121052366A', fullText: '全文内容' }), 0)
  assert.equal(detailTierOf({ publicationNumber: 'CN117556012A', title: 'x' }), 1)
  assert.equal(detailTierOf({ publicationNumber: 'CN117556012A', title: 'x' }, { googlePatentsEnabled: false }), 2)
  assert.equal(detailTierOf({ publicationNumber: 'CN117556012A', title: 'x' }, { seedDetail: { claimsText: '1. 权利要求' } }), 0)
  assert.equal(detailTierOf({ publicationNumber: 'CN900000001A', abstract: '仅摘要不算可用全文' }), 1)
  assert.equal(detailTierOf({ publicationNumber: 'NPL:abc', isNpl: true, fullText: 'paper text' }), 0)
  assert.equal(detailTierOf({ publicationNumber: 'NPL:abc', isNpl: true, title: 'paper' }), 2)
  assert.equal(detailTierOf({ recordId: 'NPL:xyz', title: 'paper' }), 2)
  assert.equal(detailTierOf({ title: 'no pub' }), 2)
  assert.equal(detailTierOf(null), 2)
})
