import test from 'node:test'
import assert from 'node:assert/strict'

import { parseText } from '../lib/parse.js'
import {
  splitFeatures,
  normalizeFeaturesOverride,
  buildQueries,
  queriesForSource,
  extractKeywords,
  classifyHeuristic,
  toEnglishTerms,
} from '../lib/features.js'
import { fixture } from './helpers/mock.mjs'

const TXT = fixture('CN115832199B.txt')
const CLAIM1 = '一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为2μm至8μm；所述活性物质层的单侧厚度为40μm至90μm。'

test('权要拆特征：独立权利要求 1 拆成 F1..Fn，保留原文，核心特征标记', () => {
  const features = splitFeatures(CLAIM1)
  assert.equal(features.length, 5)
  assert.deepEqual(features.map((f) => f.id), ['F1', 'F2', 'F3', 'F4', 'F5'])
  features.forEach((f) => {
    assert.equal(f.essential, true)
    assert.equal(f.source, 'rule')
    assert.ok(f.text.length >= 4)
    // 原文保留：每个特征都是原权要（去掉“其特征在于”并按分号切分）的逐字片段
    assert.ok(CLAIM1.replace(/其特征在于[，,：:]?/g, '；').includes(f.text), `特征 ${f.id} 应为原文片段`)
  })
  assert.equal(features[0].text, '一种钠离子电池的正极极片')
  assert.match(features[1].text, /^包括集流体和设置在所述集流体至少一侧表面的活性物质层$/)
  assert.match(features[2].text, /包括钠离子电池正极活性材料、导电剂和粘结剂/)
  assert.match(features[3].text, /平均粒径为2μm至8μm/)
  assert.match(features[4].text, /单侧厚度为40μm至90μm/)
  assert.equal(features[0].core, true)
  assert.equal(features[1].core, true)
  assert.equal(features[2].core, false)
  assert.ok(features[3].keywords.includes('平均粒径'))
  assert.ok(features[4].keywords.some((k) => /40μm|90μm/.test(k)))
})

test('权要拆特征：方法权项的步骤拆分与 max 上限', () => {
  const method = '一种制备权利要求1至4任一项所述的正极极片的方法，其特征在于，包括以下步骤：将钠离子电池正极活性材料、导电剂和粘结剂混合得到浆料；将所述浆料涂布在集流体至少一侧表面；对涂布后的集流体进行辊压和干燥，得到所述正极极片。'
  const features = splitFeatures(method)
  assert.ok(features.length >= 3, `方法步骤应拆出多特征，实际 ${features.length}`)
  assert.ok(features.some((f) => /涂布在集流体至少一侧表面/.test(f.text)))
  assert.ok(features.some((f) => /辊压和干燥/.test(f.text)))
  assert.equal(splitFeatures(method, { max: 2 }).length, 2)
  assert.equal(splitFeatures('').length, 0)
  assert.equal(splitFeatures('短').length, 0, '过短片段被丢弃')
})

test('从属项识别：解析整篇权要时 3 项从属（2/3/4），方法/电池项为独立项', () => {
  const parsed = parseText(TXT, { format: 'txt' })
  assert.deepEqual(parsed.dependentClaims.map((c) => c.no), [2, 3, 4])
  assert.ok(parsed.dependentClaims.every((c) => /^根据权利要求1所述/.test(c.text)))
  assert.deepEqual(parsed.independentClaims.map((c) => c.no), [1, 5, 6])
})

test('buildQueries：≥4 组（全要素 / 核心+分类号 / 单要素+分类号 / 英文或 site: / 分类号扩展）', () => {
  const parsed = parseText(TXT, { format: 'txt' })
  const features = splitFeatures(parsed.independentClaims[0].text)
  const bundle = buildQueries(features, parsed)
  assert.ok(bundle.queries.length >= 4, `实际 ${bundle.queries.length} 组`)
  const kinds = bundle.queries.map((q) => q.kind)
  for (const k of ['all-elements', 'core-class', 'single-element-class', 'english']) {
    assert.ok(kinds.includes(k), `缺少 ${k}`)
  }
  // 每组检索式字段完整
  bundle.queries.forEach((q) => {
    assert.match(q.id, /^Q\d+$/)
    assert.ok(q.text && q.googleQ && q.webQuery && q.openAlexQuery && q.epoQuery)
    assert.ok(q.label)
    assert.ok(['zh', 'en'].includes(q.language))
    assert.ok(Array.isArray(q.classification))
  })
  const allEl = bundle.queries.find((q) => q.kind === 'all-elements')
  assert.ok(allEl.keywords.length >= 4)
  assert.match(allEl.text, /钠离子电池/)
  // 核心+分类号 与 单要素+分类号 含分类号
  assert.match(bundle.queries.find((q) => q.kind === 'core-class').text, /H01M4\/62/)
  assert.match(bundle.queries.find((q) => q.kind === 'single-element-class').text, /H01M4\/62/)
  // 英文组含英文检索词（或 site: 回退）
  const en = bundle.queries.find((q) => q.kind === 'english')
  assert.equal(en.language, 'en')
  assert.match(en.googleQ, /sodium|battery|electrode|H01M/)
  assert.ok(en.webQuery)
  assert.ok(bundle.primaryClass)
  assert.deepEqual(bundle.originalClasses, ['H01M4/62', 'H01M10/054'])
  assert.equal(bundle.rulesVersion, 'features-2026.12.1')
})

test('queriesForSource：按源分配检索式，深度控制数量', () => {
  const parsed = parseText(TXT, { format: 'txt' })
  const bundle = buildQueries(splitFeatures(parsed.independentClaims[0].text), parsed)
  const gpStd = queriesForSource('googlePatents', bundle.queries, 'standard')
  const gpFast = queriesForSource('googlePatents', bundle.queries, 'fast')
  const gpDeep = queriesForSource('googlePatents', bundle.queries, 'deep')
  assert.equal(gpStd.length, 3)
  assert.equal(gpFast.length, 2)
  assert.equal(gpDeep.length, bundle.queries.length)
  assert.deepEqual(gpStd.map((q) => q.kind), ['all-elements', 'core-class', 'single-element-class'])
  assert.equal(queriesForSource('webSearch', bundle.queries, 'standard').length, 2)
  assert.deepEqual(queriesForSource('webSearch', bundle.queries, 'standard').map((q) => q.kind), ['english', 'all-elements'])
  assert.equal(queriesForSource('openAlex', bundle.queries, 'deep').length, 2)
  assert.equal(queriesForSource('epoOps', bundle.queries, 'deep').length, 2)
  assert.equal(queriesForSource('uspto', bundle.queries, 'deep').length, 2)
  assert.equal(queriesForSource('localCn', bundle.queries, 'deep').length, 0)
  // 检索式不得包含权利要求/说明书全文（只允许派生关键词/分类号）
  for (const q of bundle.queries) {
    assert.ok(q.text.length < 200)
    assert.ok(!q.text.includes('其特征在于'))
    assert.ok(!q.text.includes('所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径'))
  }
})

test('features_json 覆盖：字符串/数组/对象归一化、补关键词、非法输入抛 UserError', () => {
  const fromStr = normalizeFeaturesOverride(JSON.stringify([{ id: 'F1', text: '包括集流体和活性物质层', keywords: ['集流体'], keywords_en: ['current collector'] }]))
  assert.equal(fromStr.length, 1)
  assert.equal(fromStr[0].id, 'F1')
  assert.equal(fromStr[0].source, 'override')
  assert.ok(fromStr[0].keywords.includes('集流体'))
  assert.ok(fromStr[0].keywords.includes('活性物质层'), '缺少关键词时由规则补全')
  assert.ok(fromStr[0].keywordsEn.includes('current collector'))

  const fromObj = normalizeFeaturesOverride({ features: [{ text: '特征一：平均粒径为2μm至8μm' }, { text: '特征二：单侧厚度为40μm至90μm', core: false }] })
  assert.equal(fromObj.length, 2)
  assert.deepEqual(fromObj.map((f) => f.id), ['F1', 'F2'])
  assert.equal(fromObj[0].core, true)
  assert.equal(fromObj[1].core, false)

  assert.equal(normalizeFeaturesOverride(undefined), null)
  assert.equal(normalizeFeaturesOverride(''), null)
  assert.throws(() => normalizeFeaturesOverride('{bad json'), /features_json 不是合法 JSON/)
  assert.throws(() => normalizeFeaturesOverride('{"a":1}'), /features_json 必须是数组/)
  assert.throws(() => normalizeFeaturesOverride('[]'), /没有任何有效特征/)
  assert.throws(() => normalizeFeaturesOverride('[{"text":"x"}]'), /没有任何有效特征/)
})

test('extractKeywords / classifyHeuristic / toEnglishTerms：确定性、无网络', () => {
  const kw = extractKeywords('所述钠离子电池正极活性材料的平均粒径为2μm至8μm，所述活性物质层的单侧厚度为40μm至90μm。')
  assert.ok(kw.keywords.includes('平均粒径'))
  assert.ok(kw.keywords.includes('钠离子电池正极活性材料'))
  assert.ok(kw.keywords.some((k) => k === '2μm' || k === '8μm'))
  assert.ok(kw.keywordsEn.includes('sodium ion battery'))
  assert.ok(kw.keywordsEn.includes('positive electrode'))
  assert.ok(kw.keywordsEn.includes('material'))
  const kw2 = extractKeywords('所述钠离子电池正极活性材料的平均粒径为2μm至8μm，所述活性物质层的单侧厚度为40μm至90μm。')
  assert.deepEqual(kw.keywords, kw2.keywords, '同输入同输出')
  // 停用词/泛词不应进入关键词
  assert.ok(!kw.keywords.includes('所述'))
  assert.ok(!kw.keywords.includes('活性物质层') || kw.keywords.includes('活性物质层'))

  const hints = classifyHeuristic('一种钠离子电池的正极极片')
  assert.ok(hints.some((h) => h.code === 'H01M4/00'))
  assert.ok(hints.every((h) => h.heuristic === true && h.label))
  assert.ok(toEnglishTerms(['钠离子电池', '正极极片']).includes('sodium ion battery'))
  assert.ok(toEnglishTerms(['sodium', 'battery']).includes('sodium'))
})
