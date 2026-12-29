/**
 * Rule-based claim feature splitting, keyword extraction, classification hints
 * and search-query construction. No network, fully deterministic.
 */

import { UserError, uniq } from './util.js'

export const FEATURE_RULES_VERSION = 'features-2026.12.2'

/** Default maximum number of features kept from one independent claim. */
export const DEFAULT_MAX_FEATURES = 24
/** Hard limit for caller/LLM-provided features (normalizeFeaturesOverride). */
export const MAX_OVERRIDE_FEATURES = 30
/** A single rule feature longer than this is kept whole with a warning (never sliced). */
export const DEFAULT_MAX_FEATURE_CHARS = 200
/** Auto-extracted keyword caps (cleaned; no prefix/suffix slicing). */
export const AUTO_KEYWORD_LIMIT = 10
export const AUTO_KEYWORD_EN_LIMIT = 12
export const MANUAL_KEYWORD_LIMIT = 14
const MAX_KEYWORD_CHARS = 16

const STOP_PHRASES = [
  '其特征在于',
  '所述方法',
  '所述装置',
  '所述系统',
  '所述设备',
  '所述',
  '中的',
  '一种',
  '本发明',
  '实施例',
  '优选地',
  '优选',
  '进一步',
  '包括以下步骤',
  '获取',
  '接收',
  '发送',
  '来自',
  '输出',
  '回答',
  '生成',
  '执行',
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
  '获取',
  '信息',
  '数据',
  '时间',
  '用户',
  '接收',
  '发送',
  '输出',
  '回答',
  '类型',
  '全文',
  '内容',
  '生成',
  '文件',
  '包括',
  '执行',
  '处理',
  '扩展',
  '关系',
  '关系信息',
  '关系类型',
])

// NOTE: single characters 上/下/内/外/中/为/在/有 are intentionally NOT
// separators — splitting on them turned 上位制度/下位细则 into 位制度/度碎片.
// 对 is also kept to preserve 对象/对应/针对 (leading 对 is trimmed at edges).
const SINGLE_SPLIT_RE = /[的与和或及由从向将使该其无不可所能以于且还并至少一侧个种]/g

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
  // Never slice long runs into prefix4/suffix4 fragments: keep the whole term
  // (up to MAX_KEYWORD_CHARS) or skip it.
  if (v.length > MAX_KEYWORD_CHARS) return
  if (seen.has(v)) return
  seen.add(v)
  list.push(v)
}

/** Extract Chinese/English/numeric keywords from one feature text or a whole claim. */
export function extractKeywords(text, { limit = AUTO_KEYWORD_LIMIT, limitEn = AUTO_KEYWORD_EN_LIMIT } = {}) {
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
    // English words / model codes inside the same token (e.g. "H01M4/62", "SEI膜")
    for (const m of token.matchAll(/[A-Za-z][A-Za-z0-9-]{1,}/g)) {
      const w = m[0].toLowerCase()
      if (w.length < 2 || EN_STOP.has(w)) continue
      if (!seenEn.has(w)) {
        seenEn.add(w)
        keywordsEn.push(w)
      }
    }
    // Numeric values with units (e.g. 2μm, 40μm, 3.0g/cm3).
    for (const m of token.matchAll(/\d+(?:\.\d+)?\s*(?:%|℃|°C|V|A|W|mAh|Wh|g|kg|mm|cm|μm|um|nm|MPa|kPa|Hz|kHz|MHz|GHz|Ω|s|min|h|mol|mL|L)\b/g)) {
      pushKeyword(keywords, seen, m[0].replace(/\s+/g, ''))
    }
    if (!/[\u3400-\u4dbf\u4e00-\u9fff]/.test(token)) continue
    for (const part of token.split(SINGLE_SPLIT_RE)) {
      // Split CJK runs from adjacent digits/units without treating single
      // characters 上/下/内/外/中/为/在/有 as separators.
      for (const m of part.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff]+|[^\u3400-\u4dbf\u4e00-\u9fff]+/g)) {
        let run = m[0].trim()
        if (!run || !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(run)) continue
        // Trailing/leading 为 is a function word between a term and a value
        // (e.g. 平均粒径为2μm); trim it at the edge only.
        run = run.replace(/^为+|为+$/g, '').replace(/^对(?=.)/, '')
        if (run.length < 2) continue
        if (GENERIC_WORDS.has(run)) continue
        pushKeyword(keywords, seen, run)
      }
    }
  }
  // Domain dictionary hits in the original text (more reliable than runs).
  for (const [zh, en] of ZH_EN_TERMS) {
    if (raw.includes(zh)) {
      if (GENERIC_WORDS.has(zh)) continue
      if (!seen.has(zh) && zh.length >= 2) {
        seen.add(zh)
        keywords.push(zh)
      }
      if (!seenEn.has(en)) {
        seenEn.add(en)
        keywordsEn.push(en)
      }
    }
  }
  // Prefer more specific (longer) terms; stable sort keeps first-seen order
  // among equal lengths. Cap to ~10 auto keywords (no synthetic fragments).
  const ranked = [...keywords].sort((a, b) => b.length - a.length)
  return { keywords: ranked.slice(0, Math.max(1, limit)), keywordsEn: keywordsEn.slice(0, Math.max(1, limitEn)) }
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
    if (!GENERIC_WORDS.has(zh) && text.includes(zh)) add(en)
  }
  // multi-word phrases: allow up to 4 word tokens in the final query
  return out.slice(0, 10)
}

function stripClaimNumber(text) {
  return String(text || '').replace(/^\s*\d{1,3}\s*[.、．]\s*/, '').trim()
}

const WORD_CHAR = '[A-Za-z0-9\\u3400-\\u4dbf\\u4e00-\\u9fff]'
const WORD_ADJ_LINEBREAK_RE = new RegExp(`(${WORD_CHAR})\\s*\\n\\s*(?=${WORD_CHAR})`, 'g')
const CJK_PUNCT = '\\u3400-\\u4dbf\\u4e00-\\u9fff，。；：、！？（）【】《》'
const CJK_ADJ_LINEBREAK_RE = new RegExp(`([${CJK_PUNCT}])\\s*\\n\\s*(?=[${CJK_PUNCT}])`, 'g')

/**
 * PDF text extraction inserts line breaks inside words/phrases without spaces
 * (e.g. "获取\n关系信息", "上位制\n度"). Remove newlines between CJK/letter/digit
 * characters so they re-join; keep boundaries after punctuation (；。：) and
 * before enumeration markers.
 */
export function mergeClaimLineBreaks(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(WORD_ADJ_LINEBREAK_RE, '$1')
    // Line breaks next to Chinese punctuation/CJK never introduce a space
    // (e.g. "文件，\n生成" / "包括：\n获取").
    .replace(CJK_ADJ_LINEBREAK_RE, '$1')
}

function cleanFeatureText(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。；：、！？）】》])/g, '$1')
    .replace(/([，。；：、！？）】》])\s+/g, '$1')
    .replace(/([（【《])\s+/g, '$1')
    .trim()
}

/**
 * Normalize explicit enumeration markers into semicolon boundaries:
 * （1）/(1), ①, S1, 步骤1, 第一步 — only at a clause boundary so references like
 * "式（1）" or "S1所示" inside a sentence are not split.
 */
function normalizeClaimEnumerations(text) {
  let s = String(text || '')
  let found = false
  const mark = (p1) => {
    found = true
    return `${p1}；`
  }
  s = s.replace(/(^|[；;。：:，,、\n])\s*[（(]\s*\d{1,2}\s*[）)]\s*/g, (m, p1) => mark(p1))
  if (/[①-⑳]/.test(s)) {
    found = true
    s = s.replace(/[①-⑳]/g, '；')
  }
  s = s.replace(/(^|[；;。：:，,\n])\s*(?:步骤\s*\d{1,2}|[Ss]\d{1,3})\s*[、.．:：]?\s*/g, (m, p1) => mark(p1))
  s = s.replace(/(^|[；;。：:，,\n])\s*第[一二三四五六七八九十\d]{1,3}步\s*[、，,：:]?\s*/g, (m, p1) => mark(p1))
  return { text: s, found }
}

/**
 * Split an independent claim into technical features F1..Fn.
 * Rule-based: PDF line-break re-join, then split only on semicolons / full
 * stops / explicit enumeration markers / 其特征在于. Bare newlines are never
 * step separators; commas / 顿号 are used only when the whole text has no
 * explicit boundary (so "基于A，B" is never cut in half). Over-long segments
 * are kept whole with a warning instead of being shredded. Truncation at
 * `max` is reported via returned warnings (array props + splitFeaturesDetailed).
 */
export function splitFeatures(claimText, { max = DEFAULT_MAX_FEATURES, maxFeatureChars = DEFAULT_MAX_FEATURE_CHARS, keywordsOverride = false } = {}) {
  const limit = Number.isFinite(Number(max)) ? Math.max(1, Math.floor(Number(max))) : DEFAULT_MAX_FEATURES
  const charLimit = Number.isFinite(Number(maxFeatureChars)) ? Math.max(20, Math.floor(Number(maxFeatureChars))) : DEFAULT_MAX_FEATURE_CHARS
  let text = mergeClaimLineBreaks(String(claimText || '').trim())
  text = stripClaimNumber(text)
  if (!text) return []
  const warnings = []
  // Explicit boundaries must be detected before 其特征在于 becomes a '；'.
  const hadExplicit =
    /[；;]/.test(text) ||
    /其特征在于/.test(text) ||
    /。[\s\S]*\S/.test(text) ||
    /(^|[；;。：:，,、\n])\s*(?:[（(]\s*\d{1,2}\s*[）)]|[①-⑳]|步骤\s*\d{1,2}|[Ss]\d{1,3}|第[一二三四五六七八九十\d]{1,3}步)/.test(text)
  const enumerated = normalizeClaimEnumerations(text)
  text = enumerated.text
  // Drop transitional phrases that are not technical features.
  text = text.replace(/其特征在于[，,：:]?/g, '；').replace(/^\s*[；;，,]+/, '')
  const fragments = []
  const push = (s) => {
    let v = cleanFeatureText(s)
    v = v.replace(/^[；;，,、。：:\s]+|[；;，,。、：:\s]+$/g, '').trim()
    // Strip a pure lead-in like "包括：" / "包括以下步骤：" from the first step
    // so the feature text is the actual technical step.
    v = v.replace(/^(?:还)?包括(?:以下|如下)?(?:步骤|方法)?[：:]\s*/, '')
    v = v.replace(/^[；;，,、。：:\s]+|[；;，,。、：:\s]+$/g, '').trim()
    if (!v) return
    if (/^(?:还)?包括(?:以下|如下)?(?:步骤|方法)?$/.test(v)) return
    if (v.length >= 4) fragments.push(v)
  }
  for (const part of text.split(/[；;。]+/)) {
    const seg = part.trim()
    if (!seg) continue
    if (!hadExplicit) {
      for (const sub of seg.split(/[，,、]+/)) push(sub)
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
  // Over-long features: keep the whole sentence (never shred by commas) and warn.
  deduped.forEach((f, i) => {
    if (f.length > charLimit) {
      warnings.push(`特征 F${i + 1} 长度 ${f.length} 字超过单特征上限 ${charLimit} 字，已保留整句未碎切；建议用 features_json 精修`)
    }
  })
  const limited = deduped.slice(0, limit)
  const truncated = deduped.length > limit
  const dropped = truncated ? deduped.length - limit : 0
  if (truncated) {
    warnings.push(`特征数 ${deduped.length} 超过 max=${limit}，已截断保留前 ${limit} 项（丢弃 ${dropped} 项，未静默丢弃）；可提高 max 或使用 features_json 精修`)
  }
  const items = limited.map((f, i) => {
    const extracted = keywordsOverride ? { keywords: [], keywordsEn: [] } : extractKeywords(f)
    return {
      id: `F${i + 1}`,
      text: f,
      essential: true,
      core: i < Math.min(2, limited.length),
      keywords: extracted.keywords,
      keywordsEn: extracted.keywordsEn,
      keywordsManual: [],
      keywordsAuto: extracted.keywords,
      keywordsSource: 'auto',
      keywordsEnManual: [],
      keywordsEnAuto: extracted.keywordsEn,
      keywordsEnSource: 'auto',
      source: 'rule',
    }
  })
  // Non-enumerable array-level metadata: reachable as features.truncated /
  // features.dropped / features.warnings without breaking array equality/JSON.
  Object.defineProperties(items, {
    truncated: { value: truncated, enumerable: false },
    dropped: { value: dropped, enumerable: false },
    featuresTruncated: { value: truncated, enumerable: false },
    warnings: { value: warnings, enumerable: false },
    maxFeatureChars: { value: charLimit, enumerable: false },
  })
  return items
}

/** Same as splitFeatures but returns explicit metadata (for callers that need warnings/truncation). */
export function splitFeaturesDetailed(claimText, options = {}) {
  const features = splitFeatures(claimText, options)
  return {
    features,
    truncated: Boolean(features.truncated),
    dropped: Number(features.dropped) || 0,
    warnings: Array.isArray(features.warnings) ? features.warnings : [],
  }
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
  const inputItems = value.slice(0, MAX_OVERRIDE_FEATURES)
  inputItems.forEach((item, i) => {
    let text = ''
    let providedKeywords = []
    let manualKeywords = []
    let manualEn = []
    let autoHints = []
    let keywordsSourceInput = ''
    if (typeof item === 'string') text = item
    else if (item && typeof item === 'object') {
      text = String(item.text ?? item.feature ?? item.content ?? '').trim()
      const toList = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，\s]+/) : []).map((k) => String(k).trim()).filter(Boolean)
      providedKeywords = toList(item.keywords)
      manualKeywords = [...toList(item.keywords_zh), ...toList(item.keywordsManual), ...toList(item.keywords_manual)]
      manualEn = [...toList(item.keywords_en), ...toList(item.keywordsEnManual)]
      autoHints = [...toList(item.keywordsAuto), ...toList(item.keywords_auto)]
      keywordsSourceInput = String(item.keywordsSource ?? item.keywords_source ?? '').trim()
      // A round-tripped rule/auto feature keeps its keywords as auto (never
      // silently promoted to manual); only caller-provided keywords without
      // keywordsSource='auto' are treated as manual.
      if (keywordsSourceInput === 'auto') autoHints = [...providedKeywords, ...autoHints]
      else manualKeywords = [...providedKeywords, ...manualKeywords]
    }
    text = text.replace(/\s+/g, ' ').trim()
    if (text.length < 2) return
    const auto = extractKeywords(text)
    const manual = uniq(manualKeywords).slice(0, MANUAL_KEYWORD_LIMIT)
    const manualEnList = uniq(manualEn).slice(0, MANUAL_KEYWORD_LIMIT)
    const autoForQueries = uniq([...autoHints, ...auto.keywords]).slice(0, AUTO_KEYWORD_LIMIT)
    let kw
    let en
    let keywordsSource
    let keywordsEnSource
    if (manual.length) {
      // Manual keywords are the ONLY coverage denominator (order preserved).
      // Auto terms stay in keywordsAuto for query expansion only.
      kw = manual
      keywordsSource = 'manual'
      const translated = toEnglishTerms(manual)
      if (manualEnList.length) {
        en = uniq([...manualEnList, ...translated]).slice(0, MANUAL_KEYWORD_LIMIT)
        keywordsEnSource = 'manual'
      } else {
        en = translated.slice(0, MANUAL_KEYWORD_LIMIT)
        keywordsEnSource = en.length ? 'manual' : 'auto'
      }
    } else {
      kw = auto.keywords.length ? auto.keywords : autoForQueries
      keywordsSource = 'auto'
      if (manualEnList.length) {
        en = uniq([...manualEnList, ...toEnglishTerms(kw)]).slice(0, MANUAL_KEYWORD_LIMIT)
        keywordsEnSource = 'manual'
      } else {
        en = auto.keywordsEn.slice(0, AUTO_KEYWORD_EN_LIMIT)
        keywordsEnSource = 'auto'
      }
    }
    out.push({
      id: typeof item === 'object' && item?.id ? String(item.id) : `F${i + 1}`,
      text,
      essential: item?.essential !== false,
      core: typeof item?.core === 'boolean' ? item.core : i < Math.min(2, value.length),
      keywords: kw,
      keywordsEn: en,
      keywordsManual: manual,
      keywordsAuto: autoForQueries,
      keywordsSource,
      keywordsEnManual: manualEnList,
      keywordsEnAuto: auto.keywordsEn.slice(0, AUTO_KEYWORD_EN_LIMIT),
      keywordsEnSource,
      source: 'override',
    })
  })
  if (!out.length) throw new UserError('features_json 中没有任何有效特征（每项需有 text）')
  if (value.length > MAX_OVERRIDE_FEATURES) {
    const dropped = value.length - MAX_OVERRIDE_FEATURES
    Object.defineProperties(out, {
      truncated: { value: true, enumerable: false },
      dropped: { value: dropped, enumerable: false },
      warnings: { value: [`features_json 共 ${value.length} 项，超过上限 ${MAX_OVERRIDE_FEATURES}，已保留前 ${MAX_OVERRIDE_FEATURES} 项（丢弃 ${dropped} 项）`], enumerable: false },
    })
  }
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
