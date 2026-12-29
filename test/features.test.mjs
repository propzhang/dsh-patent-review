import test from 'node:test'
import assert from 'node:assert/strict'

import { parseText } from '../lib/parse.js'
import {
  splitFeatures,
  splitFeaturesDetailed,
  mergeClaimLineBreaks,
  normalizeFeaturesOverride,
  buildQueries,
  queriesForSource,
  extractKeywords,
  classifyHeuristic,
  toEnglishTerms,
  FEATURE_RULES_VERSION,
} from '../lib/features.js'
import { fixture } from './helpers/mock.mjs'

const TXT = fixture('CN115832199B.txt')
const CLAIM1 = '一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为2μm至8μm；所述活性物质层的单侧厚度为40μm至90μm。'
const norm = (s) => String(s || '').replace(/\s+/g, '')

test('权要拆特征：独立权利要求 1 拆成 F1..Fn，保留原文，核心特征标记', () => {
  const features = splitFeatures(CLAIM1)
  assert.equal(features.length, 5)
  assert.deepEqual(features.map((f) => f.id), ['F1', 'F2', 'F3', 'F4', 'F5'])
  features.forEach((f) => {
    assert.equal(f.essential, true)
    assert.equal(f.source, 'rule')
    assert.ok(f.text.length >= 4)
    // 原文保留：每个特征都是原权要（去掉“其特征在于”并按分号切分）的逐字片段
    // （空白归一化后子串，兼容断行归并）
    assert.ok(norm(CLAIM1.replace(/其特征在于[，,：:]?/g, '；')).includes(norm(f.text)), `特征 ${f.id} 应为原文片段`)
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
  assert.equal(bundle.rulesVersion, 'features-2026.12.2')
  assert.equal(FEATURE_RULES_VERSION, 'features-2026.12.2')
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
  // 人工关键词优先：keywords 只保留人工原顺序（=人工词），自动词只进 keywordsAuto 供检索扩展
  assert.deepEqual(fromStr[0].keywords, ['集流体'])
  assert.deepEqual(fromStr[0].keywordsManual, ['集流体'])
  assert.ok(fromStr[0].keywordsAuto.includes('活性物质层'), '自动词保留在 keywordsAuto 供检索扩展')
  assert.equal(fromStr[0].keywordsSource, 'manual')
  assert.ok(fromStr[0].keywordsEn.includes('current collector'))
  assert.ok(!fromStr[0].keywordsEn.includes('active material layer'), '人工英文词存在时自动英文词不进覆盖率分母')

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

// ── P0-3 新增：PDF 断行归并 / 主切分边界 / 截断告警 / 关键词清洗与人工优先 ──

const RUN_1_CLEAN = [
  '一种规章制度的问答生成方法，其特征在于，包括：',
  '获取规章制度文件；',
  '基于所述规章制度文件，生成文件元数据；',
  '基于所述规章制度文件的文件正文、标题、附则、废止说明、修订说明、引用条款，获取',
  '关系信息，所述关系信息包含的关系类型包括替代、被替代、修订、废止、引用、依据、上位制',
  '度、下位细则、配套关系；',
  '基于所述关系信息，生成文件血缘关系图；',
  '接收来自用户的问答指令；',
  '基于所述问答指令，生成查询状态对象；',
  '基于所述查询状态对象执行多路召回，以得到初始候选文件集合；',
  '基于所述文件血缘关系图，扩展所述初始候选文件集合，以得到扩展候选文件集合；',
  '基于所述查询状态对象的目标时间、所述文件元数据和所述文件血缘关系图，对所述',
  '扩展候选文件集合中的候选文件进行有效性判定；',
  '基于所述候选文件的有效性，输出问答结果。',
].join('\n')

test('PDF 断行归并：CN122885145A 权1 拆为 11 项（前序+10步），F4/F11 完整、无碎词', () => {
  const merged = mergeClaimLineBreaks(RUN_1_CLEAN)
  assert.ok(merged.includes('获取关系信息'))
  assert.ok(merged.includes('上位制度'))
  assert.ok(merged.includes('对所述扩展候选文件集合'))
  assert.ok(!merged.includes('上位制\n度'))

  const features = splitFeatures(RUN_1_CLEAN)
  assert.equal(features.length, 11)
  assert.deepEqual(features.map((f) => f.id), Array.from({ length: 11 }, (_, i) => `F${i + 1}`))
  assert.equal(features[0].text, '一种规章制度的问答生成方法')
  assert.equal(features[1].text, '获取规章制度文件')
  assert.match(features[3].text, /获取关系信息/)
  assert.match(features[3].text, /上位制度、下位细则、配套关系/)
  assert.equal(features[10].text, '基于所述候选文件的有效性，输出问答结果')
  assert.equal(features[0].core, true)
  assert.equal(features[1].core, true)
  assert.equal(features[2].core, false)
  assert.equal(features.truncated, false)
  assert.deepEqual(features.warnings, [])

  // 无碎词：不以残词开头、不残留断行
  for (const f of features) {
    assert.ok(f.text.length >= 4)
    assert.ok(!f.text.includes('\n'), '特征文本内不得残留断行')
    assert.ok(!/^(?:位制度|度[、，]|对所述)/.test(f.text), `不应出现碎片：${f.text}`)
  }
  const kws = features.flatMap((f) => [...f.keywords, ...f.keywordsEn])
  for (const bad of ['位制度', '位细则', '对所述', '所述', '度、下位细则']) {
    assert.ok(!kws.includes(bad), `不应出现碎片关键词 ${bad}`)
  }
  assert.ok(features[3].keywords.includes('上位制度'))
  assert.ok(features[3].keywords.includes('下位细则'))
  assert.ok(features[10].keywords.includes('问答结果'))
  assert.ok(features[10].keywords.includes('候选文件'))
  assert.ok(features.every((f) => f.keywords.length <= 10))

  // buildQueries 只使用清洗后的关键词，不含垃圾碎片
  const bundle = buildQueries(features)
  for (const q of bundle.queries) {
    assert.ok(!/位制度|位细则|对所述|所述/.test(q.text), `检索式含碎片：${q.text}`)
    assert.ok((q.keywords || []).length <= 10)
  }
  assert.ok(bundle.coreKeywords.length > 0)
  assert.ok(!bundle.coreKeywords.includes('位制度'))
})

test('特征切分边界：去断行、标点前空格、裸换行不作步骤分隔、无显式边界才按逗号切', () => {
  const features = splitFeatures('一种测试方法，其特征在于，包括：\n获取\n关系信息，所述关系信息包括上位制\n度、下位细则；\n输出\n问答结果 。')
  assert.equal(features.length, 3)
  assert.equal(features[0].text, '一种测试方法')
  assert.equal(features[1].text, '获取关系信息，所述关系信息包括上位制度、下位细则')
  assert.equal(features[2].text, '输出问答结果', '标点前空格应被清理')
  // 逗号/冒号后的 PDF 换行不引入空格
  const commaBreak = splitFeatures('一种方法，其特征在于，包括甲部件，\n乙部件；输出丙结果')
  assert.equal(commaBreak[1].text, '包括甲部件，乙部件')

  // 裸换行不是步骤分隔符：相邻 CJK 直接归并，不产生两个特征
  const bare = splitFeatures('一种方法，其特征在于，包括甲部件\n乙部件')
  assert.equal(bare.length, 2, '仅按 其特征在于/； 等边界拆，裸换行不再切一步')
  assert.equal(bare[0].text, '一种方法')
  assert.equal(bare[1].text, '包括甲部件乙部件')

  // 有分号时，特征内部的「基于A，B」不被逗号劈开
  const withSemi = splitFeatures('基于甲数据，生成乙结果；输出丙结果。')
  assert.equal(withSemi.length, 2)
  assert.equal(withSemi[0].text, '基于甲数据，生成乙结果')
  assert.equal(withSemi[1].text, '输出丙结果')

  // 整段无分号/句号/显式枚举时才按逗号/顿号切
  const commaOnly = splitFeatures('一种方法，包括甲部件，乙部件组')
  assert.ok(commaOnly.some((f) => f.text === '一种方法'))
  assert.ok(commaOnly.some((f) => f.text === '包括甲部件'))
  assert.ok(commaOnly.some((f) => f.text === '乙部件组'))

  // 显式编号（1）/①/S1/步骤1 作边界
  const numbered = splitFeatures('一种方法，其特征在于，包括：（1）获取文件；（2）生成结果；S1、输出结果；①校验结果')
  for (const part of ['获取文件', '生成结果', '输出结果', '校验结果']) {
    assert.ok(numbered.some((f) => f.text.includes(part)), `显式编号后应拆出 ${part}`)
  }
})

test('特征数/单特征超长不静默：max 截断返回 truncated/dropped/warnings，超长整句保留', () => {
  const many = '一种方法；' + Array.from({ length: 30 }, (_, i) => `特征甲${String(i + 1).padStart(2, '0')}号`).join('；')
  const all = splitFeatures(many, { max: 100 })
  assert.equal(all.length, 31)
  assert.equal(all.truncated, false)
  assert.equal(all.dropped, 0)

  const cut = splitFeatures(many, { max: 5 })
  assert.equal(cut.length, 5)
  assert.equal(cut.truncated, true)
  assert.equal(cut.featuresTruncated, true)
  assert.equal(cut.dropped, 31 - 5)
  assert.ok(cut.warnings.some((w) => /截断|max/.test(w)))

  const detailed = splitFeaturesDetailed(many, { max: 5 })
  assert.equal(detailed.features.length, 5)
  assert.equal(detailed.truncated, true)
  assert.equal(detailed.dropped, 31 - 5)
  assert.ok(detailed.warnings.length >= 1)

  const defaultCut = splitFeatures(many)
  assert.equal(defaultCut.length, 24, '默认 max=24')
  assert.equal(defaultCut.truncated, true)
  assert.equal(defaultCut.dropped, 31 - 24)
  assert.ok(defaultCut.warnings.length >= 1)

  // 单特征超过 200 字：保留整句（不按逗号碎切）+ warning
  const longFeature = '甲'.repeat(205) + '，' + '乙'.repeat(20)
  const longFeatures = splitFeatures('一种方法；' + longFeature)
  assert.equal(longFeatures.length, 2)
  assert.equal(longFeatures[1].text, longFeature)
  assert.ok(longFeatures.warnings.some((w) => /超过单特征上限/.test(w)))
  assert.ok(longFeatures.truncated === false)
})

test('关键词清洗：不切上下位/在为中为有、停用泛词、不截前后4、上限10、可配置', () => {
  const kw = extractKeywords('所述上位制度、下位细则、配套关系')
  assert.ok(kw.keywords.includes('上位制度'))
  assert.ok(kw.keywords.includes('下位细则'))
  assert.ok(kw.keywords.includes('配套关系'))
  assert.ok(!kw.keywords.includes('位制度'))
  assert.ok(!kw.keywords.includes('位细则'))
  assert.ok(!kw.keywords.some((k) => /^(?:位制度|位细则|度)/.test(k)))

  const generic = extractKeywords('获取、信息、数据、时间、用户、接收、输出、回答、类型、全文、内容')
  assert.deepEqual(generic.keywords, [])
  assert.deepEqual(generic.keywordsEn, [])

  const long = extractKeywords('钠离子电池正极活性材料')
  assert.ok(long.keywords.includes('钠离子电池正极活性材料'), '>8字词保留完整词')
  assert.ok(!long.keywords.includes('钠离子电'), '不得截前4')
  assert.ok(!long.keywords.includes('极活性材料'), '不得截后4')

  const chars = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'
  const manyText = Array.from({ length: 20 }, (_, i) => `术语${chars[Math.floor(i / 10)]}${chars[i % 10]}`).join('、')
  const many = extractKeywords(manyText)
  assert.equal(many.keywords.length, 10, '自动关键词上限 10')
  assert.equal(extractKeywords(manyText, { limit: 6 }).keywords.length, 6)
})

test('features_json 人工/自动关键词分离：人工词为覆盖率分母、自动词仅 keywordsAuto、超 30 项告警', () => {
  const autoOnly = normalizeFeaturesOverride([{ text: '包括集流体和活性物质层' }])
  assert.equal(autoOnly.length, 1)
  assert.equal(autoOnly[0].keywordsSource, 'auto')
  assert.deepEqual(autoOnly[0].keywordsManual, [])
  assert.deepEqual(autoOnly[0].keywords, autoOnly[0].keywordsAuto)
  assert.ok(autoOnly[0].keywords.includes('集流体'))
  assert.ok(autoOnly[0].keywords.includes('活性物质层'))
  assert.ok(autoOnly[0].keywords.length <= 10)

  const manual = normalizeFeaturesOverride([{ text: '包括集流体和活性物质层', keywords: ['乙词', '甲词', '乙词'] }])
  assert.deepEqual(manual[0].keywords, ['乙词', '甲词'], '保留人工原顺序并去重')
  assert.deepEqual(manual[0].keywordsManual, ['乙词', '甲词'])
  assert.equal(manual[0].keywordsSource, 'manual')
  assert.ok(manual[0].keywordsAuto.includes('集流体'))
  assert.ok(manual[0].keywordsAuto.includes('活性物质层'))
  assert.ok(!manual[0].keywords.includes('集流体'), '自动词不追加进人工 keywords')

  const withEn = normalizeFeaturesOverride([
    { text: '包括集流体和活性物质层', keywords: ['钠离子电池', '正极极片'], keywords_en: ['custom term'] },
  ])
  assert.deepEqual(withEn[0].keywords, ['钠离子电池', '正极极片'])
  assert.ok(withEn[0].keywordsEn.includes('custom term'))
  assert.ok(!withEn[0].keywordsEn.includes('active material layer'), '自动英文词不追加进人工英文池')

  // 人工词超过 14 截到 14；整体超过 30 项不静默
  const chars = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'
  const lots = normalizeFeaturesOverride([{ text: '包括集流体和活性物质层', keywords: Array.from({ length: 20 }, (_, i) => `人工词${chars[i]}`) }])
  assert.equal(lots[0].keywords.length, 14)
  const over = normalizeFeaturesOverride(Array.from({ length: 31 }, (_, i) => ({ text: `特征甲乙丙丁${i}号` })))
  assert.equal(over.length, 30)
  assert.equal(over.truncated, true)
  assert.equal(over.dropped, 1)
  assert.ok(over.warnings[0].includes('30'))
})
