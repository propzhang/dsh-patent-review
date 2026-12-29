/**
 * Rule-based claim feature splitting, keyword extraction, classification hints
 * and search-query construction. No network, fully deterministic.
 */

import { UserError, uniq } from './util.js'

export const FEATURE_RULES_VERSION = 'features-2026.12.1'

const STOP_PHRASES = [
  '其特征在于',
  '所述方法',
  '所述装置',
  '所述系统',
  '所述设备',
  '所述',
  '一种',
  '本发明',
  '实施例',
  '优选地',
  '优选',
  '进一步',
  '包括以下步骤',
  '包括',
  '包含',
  '设置有',
  '设置在',
  '设置于',
  '安装于',
  '安装在',
  '连接于',
  '连接在',
  '连接',
  '固定连接',
  '用于',
  '用来',
  '通过',
  '以及',
  '其中',
  '至少',
  '一个',
  '多个',
  '第一',
  '第二',
  '第三',
  '第四',
  '预设',
  '目标',
  '特定',
  '相应',
  '对应',
  '进行',
  '实现',
  '得到',
  '形成',
  '提供',
  '具有',
  '采用',
  '满足',
  '关系',
  '根据',
  '基于',
  '数值',
  '范围',
  '条件',
  '能够',
  '可以',
  '其特',
  '征在于',
  '所述权利要求',
]

const GENERIC_WORDS = new Set([
  '表面',
  '方法',
  '装置',
  '步骤',
  '系统',
  '设备',
  '结构',
  '部件',
  '组件',
  '区域',
  '部分',
  '位置',
  '方向',
  '厚度',
  '长度',
  '宽度',
  '高度',
  '主体',
  '本体',
  '两侧',
  '一侧',
  '至少',
  '多个',
  '一个',
  '预设',
  '目标',
  '特定',
  '相应',
  '对应',
  '进行',
  '实现',
  '得到',
  '形成',
  '提供',
  '具有',
  '采用',
  '满足',
  '关系',
  '根据',
  '基于',
  '数值',
  '范围',
  '条件',
  '包括',
  '包含',
  '设置',
  '连接',
  '安装',
  '固定',
  '能够',
  '可以',
])

const SINGLE_SPLIT_RE = /[的与和或及在为中上下内外由从向将使对该其有无不可所能以于且还并至少一侧个种]/g

const EN_STOP = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'with', 'by', 'is', 'are', 'be', 'as', 'at', 'from', 'that',
  'which', 'wherein', 'comprising', 'comprise', 'include', 'including', 'said', 'having', 'configured', 'device', 'method',
  'system', 'apparatus', 'unit', 'layer', 'part', 'portion', 'first', 'second', 'third', 'least', 'one', 'two', 'step',
  'steps', 'according', 'claim', 'claims', 'thereof', 'therein', 'same', 'each', 'more', 'than', 'into', 'over', 'under',
])

/** Curated bilingual domain terms for query expansion (not a general translator). */
const ZH_EN_TERMS = [
  ['钠离子电池', 'sodium ion battery'],
  ['锂离子电池', 'lithium ion battery'],
  ['二次电池', 'secondary battery'],
  ['动力电池', 'power battery'],
  ['正极极片', 'positive electrode sheet'],
  ['负极极片', 'negative electrode sheet'],
  ['正极', 'positive electrode'],
  ['负极', 'negative electrode'],
  ['极片', 'electrode sheet'],
  ['电解液', 'electrolyte'],
  ['隔膜', 'separator'],
  ['集流体', 'current collector'],
  ['活性物质层', 'active material layer'],
  ['活性物质', 'active material'],
  ['导电剂', 'conductive agent'],
  ['粘结剂', 'binder'],
  ['涂层', 'coating'],
  ['正极材料', 'positive electrode material'],
  ['磷酸铁锂', 'lithium iron phosphate'],
  ['三元材料', 'ternary material'],
  ['电池', 'battery'],
  ['电极', 'electrode'],
  ['半导体', 'semiconductor'],
  ['晶体管', 'transistor'],
  ['芯片', 'chip'],
  ['集成电路', 'integrated circuit'],
  ['存储器', 'memory'],
  ['处理器', 'processor'],
  ['神经网络', 'neural network'],
  ['模型', 'model'],
  ['训练', 'training'],
  ['推理', 'inference'],
  ['通信', 'communication'],
  ['基站', 'base station'],
  ['终端', 'terminal'],
  ['信号', 'signal'],
  ['调制', 'modulation'],
  ['编码', 'coding'],
  ['解码', 'decoding'],
  ['信道', 'channel'],
  ['载波', 'carrier'],
  ['时隙', 'slot'],
  ['参考信号', 'reference signal'],
  ['上行', 'uplink'],
  ['下行', 'downlink'],
  ['测量', 'measurement'],
  ['检测', 'detection'],
  ['测试', 'test'],
  ['电路', 'circuit'],
  ['电流', 'current'],
  ['电压', 'voltage'],
  ['温度', 'temperature'],
  ['光源', 'light source'],
  ['透镜', 'lens'],
  ['图像', 'image'],
  ['显示', 'display'],
  ['像素', 'pixel'],
  ['触控', 'touch'],
  ['摄像头', 'camera'],
  ['天线', 'antenna'],
  ['滤波器', 'filter'],
  ['放大器', 'amplifier'],
  ['转换器', 'converter'],
  ['电机', 'motor'],
  ['车辆', 'vehicle'],
  ['充电', 'charging'],
  ['放电', 'discharging'],
  ['功率', 'power'],
  ['控制', 'control'],
  ['模块', 'module'],
  ['单元', 'unit'],
  ['颗粒', 'particle'],
  ['材料', 'material'],
  ['化合物', 'compound'],
  ['组合物', 'composition'],
  ['制备', 'preparation'],
  ['方法', 'method'],
  ['装置', 'device'],
  ['系统', 'system'],
  ['步骤', 'step'],
  ['参数', 'parameter'],
  ['阈值', 'threshold'],
  ['数据', 'data'],
  ['任务', 'task'],
  ['用户', 'user'],
  ['服务器', 'server'],
  ['网络', 'network'],
  ['传输', 'transmission'],
  ['接收', 'receiving'],
  ['发送', 'sending'],
  ['调度', 'scheduling'],
  ['资源', 'resource'],
  ['帧', 'frame'],
]

const EN_BY_ZH = new Map(ZH_EN_TERMS)

/** Classification heuristics: keyword groups -> plausible IPC main groups (all real codes). */
const CLASS_HINTS = [
  { re: /电池|正极|负极|电解液|隔膜|集流体|活性物质|钠离子|锂离子|电极极片|电芯|储能/, codes: ['H01M4/00', 'H01M10/00', 'H01M50/00'], label: '电池/电极' },
  { re: /半导体|晶体管|集成电路|芯片|光刻|外延|栅极|沟道/, codes: ['H01L21/00', 'H01L29/00'], label: '半导体' },
  { re: /通信|基站|调制|编码|解码|信道|载波|时隙|参考信号|上行|下行|无线/, codes: ['H04L1/00', 'H04W72/00'], label: '通信' },
  { re: /神经网络|机器学习|模型训练|推理|分类器|注意力/, codes: ['G06N3/00', 'G06F18/00'], label: '人工智能' },
  { re: /存储|数据库|文件系统|索引|数据处理|计算机|处理器|内存/, codes: ['G06F16/00', 'G06F3/00'], label: '计算/数据' },
  { re: /测量|测试|检测电路|电流|电压|采样|校准|故障诊断/, codes: ['G01R31/00', 'G01R19/00'], label: '测量/测试' },
  { re: /充电|放电|功率变换|变换器|逆变器|电源|供电/, codes: ['H02J7/00', 'H02M3/00'], label: '电源/电力' },
  { re: /电机|发电机|转子|定子/, codes: ['H02K1/00'], label: '电机' },
  { re: /车辆|整车|自动驾驶|制动/, codes: ['B60L50/00'], label: '车辆' },
  { re: /透镜|光学|镜头|光纤|激光/, codes: ['G02B1/00'], label: '光学' },
  { re: /医疗|诊断|生理|图像引导|穿刺/, codes: ['A61B5/00'], label: '医疗' },
  { re: /碳材料|石墨烯|碳纳米管|正极材料|负极材料|无机材料|氧化物/, codes: ['C01B32/00', 'C01G'], label: '材料' },
]

export function classifyHeuristic(text) {
  const t = String(text || '')
  const out = []
  for (const hint of CLASS_HINTS) {
    if (hint.re.test(t)) for (const code of hint.codes) out.push({ code, label: hint.label, heuristic: true })
  }
  const seen = new Set()
  return out.filter((x) => (seen.has(x.code) ? false : (seen.add(x.code), true)))
}

function pushKeyword(list, seen, value) {
  const v = String(value || '').trim()
  if (!v || v.length < 2) return
  if (seen.has(v)) return
  seen.add(v)
  list.push(v)
}

/** Extract Chinese/English/numeric keywords from one feature text or a whole claim. */
export function extractKeywords(text) {
  const raw = String(text || '')
  let cleaned = raw.replace(/[（(]\s*\d+\s*[）)]/g, ' ').replace(/[①-⑳]/g, ' ')
  for (const p of STOP_PHRASES) cleaned = cleaned.split(p).join(' ')
  cleaned = cleaned.replace(/[，,。；;：:、！？!?（）()\[\]【】{}<>《》"“”'‘’]/g, ' ')
  const keywords = []
  const seen = new Set()
  const keywordsEn = []
  const seenEn = new Set()
  const tokens = cleaned.split(/\s+/).filter(Boolean)
  for (const token of tokens) {
    if (/[\u4e00-\u9fff]/.test(token)) {
      for (const part of token.split(SINGLE_SPLIT_RE)) {
        const run = part.trim()
        if (!run || !/[\u4e00-\u9fff]/.test(run)) continue
        if (GENERIC_WORDS.has(run)) continue
        if (run.length >= 2 && run.length <= 8) pushKeyword(keywords, seen, run)
        else if (run.length > 8) {
          pushKeyword(keywords, seen, run)
          pushKeyword(keywords, seen, run.slice(0, 4))
          pushKeyword(keywords, seen, run.slice(-4))
        }
      }
    }
    // English words / model codes inside the same token (e.g. "H01M4/62", "SEI膜")
    for (const m of token.matchAll(/[A-Za-z][A-Za-z0-9-]{1,}/g)) {
      const w = m[0].toLowerCase()
      if (w.length < 2 || EN_STOP.has(w)) continue
      if (!seenEn.has(w)) {
        seenEn.add(w)
        keywordsEn.push(w)
      }
    }
    for (const m of token.matchAll(/\d+(?:\.\d+)?\s*(?:%|℃|°C|V|A|W|mAh|Wh|g|kg|mm|cm|μm|um|nm|MPa|kPa|Hz|kHz|MHz|GHz|Ω|s|min|h|mol|mL|L)\b/g)) {
      pushKeyword(keywords, seen, m[0].replace(/\s+/g, ''))
    }
  }
  // Domain dictionary hits in the original text (more reliable than runs).
  for (const [zh, en] of ZH_EN_TERMS) {
    if (raw.includes(zh)) {
      if (!seen.has(zh) && zh.length >= 2 && !GENERIC_WORDS.has(zh)) {
        seen.add(zh)
        keywords.push(zh)
      }
      if (!seenEn.has(en)) {
        seenEn.add(en)
        keywordsEn.push(en)
      }
    }
  }
  return { keywords: keywords.slice(0, 14), keywordsEn: keywordsEn.slice(0, 12) }
}

export function toEnglishTerms(keywords, rawText = '') {
  const out = []
  const seen = new Set()
  const add = (v) => {
    const s = String(v || '').trim().toLowerCase()
    if (!s || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }
  for (const kw of keywords) {
    if (EN_BY_ZH.has(kw)) add(EN_BY_ZH.get(kw))
    // exact English keywords pass through
    if (/^[a-z][a-z0-9-]{1,}$/i.test(kw)) add(kw)
  }
  const text = String(rawText || '')
  for (const [zh, en] of ZH_EN_TERMS) {
    if (text.includes(zh)) add(en)
  }
  // multi-word phrases: allow up to 4 word tokens in the final query
  return out.slice(0, 10)
}

function stripClaimNumber(text) {
  return String(text || '').replace(/^\s*\d{1,3}\s*[.、．]\s*/, '').trim()
}

/**
 * Split an independent claim into technical features F1..Fn.
 * Rule-based: semicolons / numbered markers / 其特征在于 / over-long commas.
 */
export function splitFeatures(claimText, { max = 12, keywordsOverride = false } = {}) {
  let text = stripClaimNumber(String(claimText || '').replace(/\r\n?/g, '\n').trim())
  if (!text) return []
  // Normalize enumerated markers into semicolon separators.
  text = text.replace(/[（(]\s*(\d{1,2})\s*[）)]/g, '；').replace(/[①-⑳]/g, '；')
  // Drop transitional phrases that are not technical features.
  text = text.replace(/其特征在于[，,：:]?/g, '；').replace(/^\s*[；;，,]+/, '')
  const fragments = []
  const push = (s) => {
    const v = String(s || '').replace(/^[；;，,、\s]+|[；;，,。、\s]+$/g, '').trim()
    if (v.length >= 4) fragments.push(v)
  }
  for (const part of text.split(/[；;\n]+/)) {
    const seg = part.trim()
    if (!seg) continue
    if (seg.length > 60 && /[，,]/.test(seg)) {
      for (const sub of seg.split(/[，,]+/)) push(sub)
    } else {
      push(seg)
    }
  }
  if (fragments.length === 0) push(text)
  const deduped = []
  const seen = new Set()
  for (const f of fragments) {
    if (seen.has(f)) continue
    seen.add(f)
    deduped.push(f)
  }
  const limited = deduped.slice(0, max)
  return limited.map((f, i) => {
    const extracted = keywordsOverride ? { keywords: [], keywordsEn: [] } : extractKeywords(f)
    return {
      id: `F${i + 1}`,
      text: f,
      essential: true,
      core: i < Math.min(2, limited.length),
      keywords: extracted.keywords,
      keywordsEn: extracted.keywordsEn,
      source: 'rule',
    }
  })
}

/** Normalize caller/LLM-provided features (JSON string or array); fills keywords when missing. */
export function normalizeFeaturesOverride(input, { rawText = '' } = {}) {
  if (input === undefined || input === null || input === '') return null
  let value = input
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input)
    } catch (error) {
      throw new UserError(`features_json 不是合法 JSON：${error.message}`)
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.features)) value = value.features
  if (!Array.isArray(value)) throw new UserError('features_json 必须是数组，或 {features:[...]}')
  const out = []
  value.slice(0, 30).forEach((item, i) => {
    let text = ''
    let keywords = []
    let keywordsEn = []
    if (typeof item === 'string') text = item
    else if (item && typeof item === 'object') {
      text = String(item.text ?? item.feature ?? item.content ?? '').trim()
      if (Array.isArray(item.keywords)) keywords = item.keywords.map((k) => String(k).trim()).filter(Boolean)
      if (Array.isArray(item.keywords_zh)) keywords.push(...item.keywords_zh.map((k) => String(k).trim()).filter(Boolean))
      if (Array.isArray(item.keywords_en)) keywordsEn = item.keywords_en.map((k) => String(k).trim()).filter(Boolean)
      else if (typeof item.keywords_en === 'string') keywordsEn = item.keywords_en.split(/[,，\s]+/).filter(Boolean)
    }
    text = text.replace(/\s+/g, ' ').trim()
    if (text.length < 2) return
    const auto = extractKeywords(text)
    const kw = uniq([...keywords, ...auto.keywords]).slice(0, 14)
    const en = uniq([...keywordsEn, ...auto.keywordsEn, ...toEnglishTerms(kw, text)]).slice(0, 14)
    out.push({
      id: typeof item === 'object' && item?.id ? String(item.id) : `F${i + 1}`,
      text,
      essential: item?.essential !== false,
      core: typeof item?.core === 'boolean' ? item.core : i < Math.min(2, value.length),
      keywords: kw,
      keywordsEn: en,
      source: 'override',
    })
  })
  if (!out.length) throw new UserError('features_json 中没有任何有效特征（每项需有 text）')
  return out
}

function classCodesFor(parsed, allText) {
  const original = uniq([...(parsed?.ipc || []), ...(parsed?.cpc || [])]).map((c) => String(c).toUpperCase())
  const heuristic = classifyHeuristic(allText)
  const codes = uniq([...original, ...heuristic.map((h) => h.code)])
  return { original, heuristic, classes: codes.slice(0, 6) }
}

/**
 * Build >= 4 deterministic search queries from features + classification hints.
 * Returns { queries, coreKeywords, coreKeywordsEn, classes, ... }.
 */
export function buildQueries(features, parsed = {}) {
  const rawText = [parsed?.title, parsed?.abstract, ...(features || []).map((f) => f.text)].filter(Boolean).join('\n')
  const allText = [parsed?.claimsText, ...(features || []).map((f) => f.text)].filter(Boolean).join('\n') || rawText
  const freq = new Map()
  const firstAt = new Map()
  ;(features || []).forEach((f) => {
    for (const kw of f.keywords || []) {
      freq.set(kw, (freq.get(kw) || 0) + 1)
      if (!firstAt.has(kw)) firstAt.set(kw, firstAt.size)
    }
  })
  let coreKeywords = [...freq.keys()].sort((a, b) => freq.get(b) - freq.get(a) || firstAt.get(a) - firstAt.get(b))
  if (coreKeywords.length === 0) coreKeywords = extractKeywords(rawText).keywords
  coreKeywords = coreKeywords.slice(0, 10)
  let enTerms = []
  ;(features || []).forEach((f) => {
    for (const en of [...(f.keywordsEn || [])]) enTerms.push(en)
  })
  enTerms = uniq([...enTerms, ...toEnglishTerms(coreKeywords, rawText)]).slice(0, 12)
  const cls = classCodesFor(parsed, allText)
  const classesForQuery = cls.classes
  const primaryClass = classesForQuery[0] || ''

  // Feature with the richest keywords is used for the single-element query.
  let single = features?.[0]
  for (const f of features || []) if ((f.keywords?.length || 0) > (single?.keywords?.length || 0)) single = f
  const singleKeywords = (single?.keywords || coreKeywords).slice(0, 5)

  const queries = []
  if (coreKeywords.length > 0 || classesForQuery.length > 0) {
    const all = coreKeywords.slice(0, 8).join(' ').trim() || classesForQuery.slice(0, 3).join(' ')
    queries.push({
      id: `Q${queries.length + 1}`,
      kind: 'all-elements',
      label: '全要素检索式',
      text: all,
      googleQ: all,
      webQuery: `${coreKeywords.slice(0, 6).join(' ')} 专利 对比文件`.trim(),
      openAlexQuery: enTerms.slice(0, 8).join(' ') || all,
      epoQuery: cqlFromKeywords(coreKeywords.slice(0, 4)),
      language: 'zh',
      classification: classesForQuery.slice(0, 2),
      keywords: coreKeywords.slice(0, 8),
    })

    const coreClass = `${coreKeywords.slice(0, 4).join(' ')} ${classesForQuery.slice(0, 2).join(' ')}`.trim()
    queries.push({
      id: `Q${queries.length + 1}`,
      kind: 'core-class',
      label: '核心要素+分类号',
      text: coreClass,
      googleQ: coreClass,
      webQuery: `${coreKeywords.slice(0, 4).join(' ')} ${primaryClass} 专利`.trim(),
      openAlexQuery: enTerms.slice(0, 6).join(' ') || coreKeywords.slice(0, 4).join(' '),
      epoQuery: cqlFromKeywords(coreKeywords.slice(0, 3), classesForQuery.slice(0, 2)),
      language: 'zh',
      classification: classesForQuery.slice(0, 2),
      keywords: coreKeywords.slice(0, 4),
    })

    const singleQ = `${singleKeywords.join(' ')} ${primaryClass}`.trim()
    queries.push({
      id: `Q${queries.length + 1}`,
      kind: 'single-element-class',
      label: '单要素+分类号',
      text: singleQ,
      googleQ: singleQ,
      webQuery: `${singleKeywords.join(' ')} ${primaryClass} 专利`.trim(),
      openAlexQuery: uniq([...(single?.keywordsEn || []), ...toEnglishTerms(singleKeywords, single?.text || '')]).slice(0, 6).join(' ') || singleKeywords.join(' '),
      epoQuery: cqlFromKeywords(singleKeywords.slice(0, 4), [primaryClass].filter(Boolean)),
      language: 'zh',
      classification: [primaryClass].filter(Boolean),
      keywords: singleKeywords,
    })

    const enQuery = enTerms.slice(0, 8).join(' ')
    const enGoogle = enQuery || classesForQuery.slice(0, 2).join(' ') || coreKeywords.slice(0, 4).join(' ')
    queries.push({
      id: `Q${queries.length + 1}`,
      kind: 'english',
      label: '英文 / site:patents.google.com',
      text: enQuery || `site:patents.google.com ${coreKeywords.slice(0, 4).join(' ')}`.trim(),
      googleQ: enGoogle,
      webQuery: `site:patents.google.com ${enQuery || coreKeywords.slice(0, 6).join(' ')}`.trim(),
      openAlexQuery: enQuery || coreKeywords.join(' '),
      epoQuery: enQuery ? cqlFromKeywords(enQuery.split(/\s+/).slice(0, 4)) : cqlFromKeywords(coreKeywords.slice(0, 4)),
      language: 'en',
      classification: classesForQuery.slice(0, 2),
      keywords: enTerms.slice(0, 8),
    })

    if (classesForQuery.length > 0) {
      const clsQ = classesForQuery.slice(0, 4).join(' ')
      queries.push({
        id: `Q${queries.length + 1}`,
        kind: 'classification',
        label: '分类号扩展',
        text: clsQ,
        googleQ: clsQ,
        webQuery: `${clsQ} patent`.trim(),
        openAlexQuery: enQuery || coreKeywords.slice(0, 4).join(' '),
        epoQuery: cqlFromKeywords([], classesForQuery.slice(0, 3)),
        language: 'zh',
        classification: classesForQuery.slice(0, 4),
        keywords: [],
      })
    }
  }
  return {
    queries,
    coreKeywords,
    coreKeywordsEn: enTerms,
    originalClasses: cls.original,
    heuristicClasses: cls.heuristic.map((h) => h.code),
    classes: classesForQuery,
    primaryClass,
    generatedAt: new Date().toISOString(),
    rulesVersion: FEATURE_RULES_VERSION,
    note: '检索式由规则生成；分类号启发式仅作检索扩展，不代表审查结论。',
  }
}

function cqlFromKeywords(keywords, classes = []) {
  const parts = []
  for (const kw of keywords || []) {
    const k = String(kw || '').trim()
    if (!k) continue
    parts.push(/^[A-Za-z0-9 -]+$/.test(k) ? `ta all "${k}"` : `ta all "${k}"`)
  }
  for (const c of classes || []) {
    if (!c) continue
    parts.push(`cl="${c}"`)
  }
  return parts.join(' and ') || 'ta all "patent"'
}

/** Choose which generated queries a given source should run, per search depth. */
export function queriesForSource(source, queries, depth = 'standard') {
  const all = queries || []
  const byKind = (kind) => all.find((q) => q.kind === kind)
  const en = byKind('english')
  const allEl = byKind('all-elements')
  const coreClass = byKind('core-class')
  const single = byKind('single-element-class')
  const cls = byKind('classification')
  let picked = []
  if (source === 'googlePatents') picked = [allEl, coreClass, single, cls, en]
  else if (source === 'webSearch') picked = [en, allEl]
  else if (source === 'openAlex') picked = [en, allEl]
  else if (source === 'epoOps') picked = [coreClass, allEl]
  else if (source === 'uspto') picked = [allEl, coreClass]
  else picked = []
  picked = picked.filter(Boolean)
  if (depth === 'fast') picked = picked.slice(0, source === 'googlePatents' ? 2 : 1)
  else if (depth === 'standard') picked = picked.slice(0, source === 'googlePatents' ? 3 : 2)
  return picked
}
