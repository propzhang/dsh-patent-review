/**
 * Markdown / CSV report rendering (sections A–G + audit) for a patent review run.
 * All statements are drafts for human review; no legal conclusion is asserted.
 * Every external/untrusted string (titles, applicants, quotes, URLs, seed data,
 * errors) passes through esc() before being written into Markdown/CSV.
 */

import { DISCLAIMER, PLUGIN_NAME, PLUGIN_VERSION, RULES_VERSION } from './util.js'
import { FEATURE_RULES_VERSION } from './features.js'

/**
 * Escape untrusted external text for safe inclusion in Markdown tables,
 * headings, bullet lines and (if a Markdown renderer allows raw HTML) HTML.
 * `& < > "` are entity-escaped so raw tags/scripts never pass through; `|`
 * is table-escaped; newlines collapse to spaces.
 */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

function escSlice(value, max) {
  return esc(String(value ?? '').slice(0, max))
}

function statusLabel(s) {
  const map = {
    ok: 'ok',
    disabled: 'disabled（已关闭/隐私拦截）',
    not_configured: 'not_configured（未配置）',
    not_available: 'not_available（未接入）',
    error: 'error（失败）',
    timeout: 'timeout（超时）',
    blocked: 'blocked（反自动化熔断/被拦截）',
    no_results: 'no_results（无命中）',
  }
  return map[s] || s || '—'
}

function pct(v) {
  return Math.round((Number(v) || 0) * 100)
}

function keywordCounts(cell) {
  const d = cell?.keywordDetail
  const total = Number.isFinite(Number(d?.total)) ? Number(d.total) : 0
  const matched = Number.isFinite(Number(d?.matched)) ? Number(d.matched) : (cell?.matchedKeywords?.length || 0)
  const matchedKeywords = (Array.isArray(cell?.matchedKeywords) && cell.matchedKeywords.length) ? cell.matchedKeywords : (Array.isArray(d?.matchedKeywords) ? d.matchedKeywords : [])
  const missingKeywords = (Array.isArray(cell?.missingKeywords) && cell.missingKeywords.length) ? cell.missingKeywords : (Array.isArray(d?.missingKeywords) ? d.missingKeywords : [])
  return { matched, total, pool: d?.pool || '', matchedKeywords, missingKeywords }
}

function fmtKeywordList(list, max = 4) {
  const arr = (Array.isArray(list) ? list : []).map((x) => String(x)).filter(Boolean)
  if (!arr.length) return ''
  const shown = arr.slice(0, max).join('、')
  return arr.length > max ? `${shown} 等${arr.length}个` : shown
}

/** Compact clue text for a cell (no outer escaping; caller applies esc()). */
function keywordClueLabel(cell, { maxList = 2 } = {}) {
  const kd = keywordCounts(cell)
  const cov = pct(cell?.keywordCoverage)
  if (kd.total > 0) {
    const list = maxList > 0 ? fmtKeywordList(kd.matchedKeywords, maxList) : ''
    return `关键词 ${cov}%，${kd.matched}/${kd.total}${list ? `：${list}` : ''}`
  }
  return `关键词 ${cov}%`
}

export function cellLabel(cell) {
  if (!cell) return '未核验'
  if (cell.status === 'hit') {
    const ev = cell.evidence?.[0]
    const loc = ev ? (ev.claimNo ? `权${ev.claimNo}` : ev.paraNo ? ev.paraNo : ev.label || '') : ''
    const norm = ev?.grade === 'normalized_whitespace' ? 'NFKC/空白归一化' : ''
    const parts = [loc, norm].filter(Boolean).join('，')
    return `命中${parts ? `（${parts}）` : ''}`
  }
  if (cell.status === 'partial') {
    const ev = cell.evidence?.[0]
    if (ev?.kind === 'normalized') return '部分（归一化命中，需人工确认）'
    return `部分（${keywordClueLabel(cell, { maxList: 2 })}）`
  }
  if (cell.status === 'unverified') return '未核验'
  if (pct(cell.keywordCoverage) > 0) return `未命中（${keywordClueLabel(cell, { maxList: 0 })}）`
  return '未命中'
}

/** Per-candidate coverage summary with graceful fallback for legacy matrix rows. */
function summaryCellText(m, totalFeatures, label) {
  const s = m.summary || {}
  const feats = Array.isArray(m.features) ? m.features : []
  const hits = Number(s.hits) || 0
  const keywordPartials = Number.isFinite(Number(s.keywordPartials))
    ? Number(s.keywordPartials)
    : feats.filter((x) => x.status === 'partial' && x.evidence?.[0]?.kind === 'keyword').length
  const unverified = Number(s.unverified) || 0
  const compared = feats.filter((x) => x.status !== 'unverified')
  const comparedCount = Number.isFinite(Number(s.comparedCount)) ? Number(s.comparedCount) : compared.length
  const hitCoverage = Number.isFinite(Number(s.hitCoverage))
    ? Number(s.hitCoverage)
    : Number.isFinite(Number(s.verbatimCoverage))
      ? Number(s.verbatimCoverage)
      : totalFeatures
        ? hits / totalFeatures
        : 0
  const kwVals = compared.map((x) => Number(x.keywordCoverage) || 0)
  const kwMax = Number.isFinite(Number(s.keywordCoverageMax)) ? Number(s.keywordCoverageMax) : (kwVals.length ? Math.max(...kwVals) : 0)
  const kwAvg = Number.isFinite(Number(s.keywordCoverageAvg)) ? Number(s.keywordCoverageAvg) : (kwVals.length ? kwVals.reduce((a, b) => a + b, 0) / kwVals.length : 0)
  return `逐字覆盖 ${pct(hitCoverage)}%（${hits}/${totalFeatures}）；关键词线索 最高 ${pct(kwMax)}% / 平均 ${pct(kwAvg)}%（关键词部分 ${keywordPartials} 项，不计入 X/Y）；未核验 ${unverified}；已对照 ${comparedCount}/${totalFeatures}；标签 ${esc(label || '—')}`
}

/**
 * Neutralize spreadsheet formula injection for any untrusted cell value.
 * Prefixes = + - @ tab CR with an apostrophe; also quotes and escapes quotes.
 */
export function csvCell(v) {
  let s = String(v ?? '').replace(/\r?\n/g, ' ')
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  return `"${s.replace(/"/g, '""')}"`
}

export function candidatesCsv(candidates) {
  const header = [
    'rank', 'publicationNumber', 'title', 'applicant', 'publicationDate', 'applicationDate', 'priorityDate',
    'source', 'score', 'coverage', 'hits', 'partials', 'adviceLabel', 'dateStatus', 'url',
    'detailAvailable', 'detailOrigin', 'fetchReason', 'hits', 'partials', 'keywordPartials', 'verbatimCoverage',
    'keywordCoverageAvg', 'matchedKeywords', 'independentClaimNo',
  ]
  const rows = [header.join(',')]
  const q = csvCell
  candidates.forEach((c, i) => {
    const boolCell = (v) => (v === undefined || v === null ? '' : v ? 'true' : 'false')
    const matchedKw = Array.isArray(c.matchedKeywords)
      ? c.matchedKeywords.map((k) => (typeof k === 'string' ? k : k?.k || k?.keyword || '')).filter(Boolean).join(';')
      : c.matchedKeywords ?? ''
    rows.push(
      [
        i + 1,
        q(c.publicationNumber),
        q(c.title),
        q(c.applicant),
        q(c.publicationDate || ''),
        q(c.applicationDate || ''),
        q(c.priorityDate || ''),
        q(c.source),
        c.score ?? '',
        c.coverage ?? '',
        c.hits ?? '',
        c.partials ?? '',
        q(c.adviceLabel || ''),
        q(c.dateStatus || ''),
        q(c.url || ''),
        boolCell(c.detailAvailable),
        q(c.detailOrigin ?? c.origin ?? ''),
        q(c.fetchReason ?? c.reason ?? ''),
        c.hits ?? '',
        c.partials ?? '',
        c.keywordPartials ?? '',
        c.verbatimCoverage ?? c.hitCoverage ?? (c.coverage !== undefined && c.coverage !== null && c.partials === 0 ? c.coverage : ''),
        c.keywordCoverageAvg ?? '',
        q(matchedKw),
        c.independentClaimNo ?? '',
      ].join(','),
    )
  })
  return rows.join('\n') + '\n'
}

/** One row per (candidate, feature) cell: status, keyword clue coverage, evidence location/quote/url. */
export function matrixCsv(matrix) {
  const header = ['candidate', 'featureId', 'status', 'coverage', 'matchedKeywords', 'claimNo', 'paraNo', 'quote', 'url']
  const rows = [header.join(',')]
  for (const m of matrix || []) {
    const cand = m.publicationNumber || m.recordId || ''
    for (const cell of m.features || []) {
      const ev = cell.evidence?.[0]
      const kwCoverage = Number.isFinite(Number(cell.keywordCoverage)) ? cell.keywordCoverage : ''
      rows.push(
        [
          csvCell(cand),
          csvCell(cell.featureId || ''),
          csvCell(cell.status || ''),
          kwCoverage === '' ? '' : csvCell(String(Math.round(Number(kwCoverage) * 1000) / 1000)),
          csvCell((cell.matchedKeywords || []).join(';')),
          csvCell(ev?.claimNo ?? ''),
          csvCell(ev?.paraNo ?? ''),
          csvCell(ev?.quote ?? ''),
          csvCell(ev?.url || m.detailUrl || ''),
        ].join(','),
      )
    }
  }
  return rows.join('\n') + '\n'
}

export function renderReport(ctx) {
  const {
    runId,
    generatedAt,
    target,
    cutoff,
    dateContext,
    privacy,
    features,
    featuresSource,
    queriesBundle,
    sourceStatus,
    queriesExecuted,
    candidates,
    conflictApplications,
    conflictUnknown = [],
    undated,
    excluded,
    duplicates,
    matrix,
    advice,
    manifest,
    timings,
    warnings,
    needsInput,
  } = ctx
  const lines = []
  const push = (...xs) => lines.push(...xs)
  const totalFeatures = features.length
  const conflictBase = dateContext?.applicationDate || cutoff.date
  const conflictBaseSource = dateContext?.applicationDateSource === 'application' ? '申请日' : 'cutoff 近似（缺申请日）'
  const conflictCountry = dateContext?.country || 'CN'
  push(
    '# 专利审查检索报告（草稿）',
    '',
    `> **${DISCLAIMER}**`,
    '',
    `- 生成时间：${esc(generatedAt)}`,
    `- run_id：\`${esc(runId)}\`｜插件：${esc(PLUGIN_NAME)} v${esc(PLUGIN_VERSION)}｜规则：${esc(RULES_VERSION)} / ${esc(FEATURE_RULES_VERSION)}`,
    `- 审查对象：${esc(target.publicationNumber || target.applicationNumber || target.fileName || target.sourceKind || '(未知)')}${target.title ? `《${esc(target.title)}》` : ''}`,
    `- 检索截止日（cutoff）：**${esc(cutoff.date || '缺失')}**（来源：${esc(cutoff.source)}${cutoff.warning ? `；警告：${esc(cutoff.warning)}` : ''}）`,
    ...(dateContext
      ? [
          `- 本申请申请日：**${esc(dateContext.applicationDate || '缺失')}**（来源：${esc(dateContext.applicationDateSource === 'application' ? '申请日' : '以 cutoff 近似（缺申请日）')}）；抵触申请按「同国（${esc(dateContext.country)}）、申请日 < 本申请申请日、公开日 ≥ 本申请申请日」判定；现有技术按公开日 < cutoff 判定。`,
        ]
      : []),
    `- 隐私模式：**${esc(privacy.mode)}**（${privacy.localOnly ? '本地零外网' : '已公开标准模式'}；原因：${esc((privacy.reasons || []).join('、'))}）；本次外呼请求数：**${privacy.outboundRequests}**`,
    `- 独立权利要求特征数：${totalFeatures}（来源：${esc(featuresSource)}）；检索式 ${queriesBundle.queries.length} 组`,
    '',
  )

  // ── A. 初步结论草稿 ──
  push('## A. 初步结论草稿（建议草稿，需人工复核）', '')
  if (needsInput?.length) {
    push(`> **需要补充输入后再检索**：${esc(needsInput.join('；'))}`, '')
  }
  if (!candidates.length && !(conflictApplications || []).length && !(conflictUnknown || []).length && !(undated || []).length) {
    push(`- 本次**未检索到**可参与评价的现有技术候选（不代表不存在对比文件，也不代表本申请具备新颖性/创造性）。`)
    if (privacy.localOnly) push('- 当前为 strict/离线模式：插件未发起任何外网检索；可启用本地库、提供已公开文本到标准模式，或由人工检索。')
  } else {
    push(`- 初步标签（草稿）：**${esc(advice.label === 'none' ? '证据不足/未形成 X/Y/A' : advice.label)}**。${esc(advice.summary)}`)
    if (advice.xCandidates.length) {
      push(`- X 类候选（单篇逐字覆盖全部 ${totalFeatures} 项特征）：
${advice.xCandidates.map((p) => `  - ${esc(p)}`).join('\n')}`)
    }
    if (advice.yCandidates.length) {
      for (const y of advice.yCandidates) {
        push(`- Y 类候选（需组合）：主候选 ${esc(y.primary)}（逐字命中 ${y.hits}/${totalFeatures}，部分 ${y.partials}${y.partialFeatures?.length ? `：${esc(y.partialFeatures.join('、'))}` : ''}）；补缺：${esc(y.complements.map((c) => `${c.featureId} ← ${c.candidates.join('、')}`).join('；'))}。`)
      }
    }
    if (!advice.xCandidates.length && !advice.yCandidates.length) {
      push(`- 未形成单篇 X 或组合 Y 候选；A 类背景/最接近现有技术候选：${advice.aCandidates.length ? esc(advice.aCandidates.join('、')) : '无'}。`)
    }
    push('')
    push(`- **仅作线索**：单篇覆盖仅基于逐字文本对照（逐字或 NFKC/空白归一化；仅大小写/去空白归一化后一致者降为「部分（归一化命中）」，不计入 X/Y），未评估等同、隐含公开、结合启示与公知常识；不得据此直接认定新颖性/创造性。`)
    if ((conflictApplications || []).length) push(`- 抵触申请候选（单列，不参与 X/Y）：${conflictApplications.map((c) => esc(c.publicationNumber || c.recordId)).join('、')}（详见 B.1）。`)
    if ((conflictUnknown || []).length) push(`- 公开日 ≥ 本申请申请日但缺申请日、无法判断是否构成抵触申请：${conflictUnknown.map((c) => esc(c.publicationNumber || c.recordId)).join('、')}（单列待人工核对，详见 B.1.1）。`)
  }
  push('')

  // ── B. 候选对比文件表 ──
  push('## B. 候选对比文件表', '')
  push(`按 cutoff（${esc(cutoff.date || '—')}）过滤并同族去重后，合格现有技术候选 ${candidates.length} 篇（公开日早于 cutoff）；其中取前 ${matrix.length} 篇做详情/全文对照。`, '')
  if (candidates.length) {
    push('| # | 公开号/记录 | 标题 | 申请人 | 公开日 | 申请日 | 优先权日 | 来源 | 得分 | 覆盖（命中/部分/总） | 标签 |')
    push('|---|---|---|---|---|---|---|---|---|---|---|')
    candidates.forEach((c, i) => {
      push(`| ${i + 1} | ${esc(c.publicationNumber || c.recordId)} | ${escSlice(c.title, 80)} | ${escSlice(c.applicant, 40)} | ${esc(c.publicationDate || 'unknown')} | ${esc(c.applicationDate || 'unknown')} | ${esc(c.priorityDate || 'unknown')} | ${esc(c.source)} | ${esc(c.score ?? '—')} | ${esc(c.hits ?? '—')}/${esc(c.partials ?? '—')}/${totalFeatures} | ${esc(c.adviceLabel || '—')} |`)
    })
    push('')
    if (duplicates?.length) {
      push(`- 同族/同号合并：${duplicates.length} 条（保留最早公开）；明细见 \`candidates.json\` 的 \`duplicates\`。`)
    }
    if (excluded?.length) {
      push(`- 因公开日 ≥ cutoff 且非抵触申请而排除：${excluded.length} 条（${excluded.slice(0, 8).map((e) => `${esc(e.publicationNumber || e.recordId)}:${esc(e.publicationDate || 'unknown')}`).join('、')}${excluded.length > 8 ? ' 等' : ''}）。`)
    }
    push('')
  } else {
    push('（无合格现有技术候选）', '')
  }
  push('### B.1 抵触申请候选（单列，不参与 X/Y 组合评价）', '')
  if (conflictApplications?.length) {
    push('| # | 公开号/记录 | 标题 | 申请日 | 公开日 | 来源 | 说明 |')
    push('|---|---|---|---|---|---|---|')
    conflictApplications.forEach((c, i) => {
      push(`| ${i + 1} | ${esc(c.publicationNumber || c.recordId)} | ${escSlice(c.title, 80)} | ${esc(c.applicationDate || 'unknown')} | ${esc(c.publicationDate || 'unknown')} | ${esc(c.source)} | 同国（${esc(c.targetCountry || conflictCountry)}）申请日 < 本申请申请日（${esc(c.applicationReferenceDate || conflictBase)}，${esc(conflictBaseSource)}）且 公开日 ≥ 本申请申请日，请人工复核是否构成抵触申请 |`)
    })
    push('')
    push('> 抵触申请仅可能影响新颖性判断，不能与现有技术组合评价创造性；本表仅为日期规则筛出的线索，构成与否需人工核对申请日/公开日、本国/他国法域与同族关系。', '')
  } else {
    push(`无（未发现同时满足「同国（${esc(conflictCountry)}）申请日 < 本申请申请日（${esc(conflictBase)}）且 公开日 ≥ 本申请申请日」的候选；缺申请日的候选不会冒充抵触申请）。`, '')
  }
  if (conflictUnknown?.length) {
    push('### B.1.1 抵触申请待确认（公开日 ≥ 本申请申请日但缺申请日，单列）', '')
    push('| # | 公开号/记录 | 标题 | 公开日 | 来源 | 说明 |')
    push('|---|---|---|---|---|---|')
    conflictUnknown.forEach((c, i) => push(`| ${i + 1} | ${esc(c.publicationNumber || c.recordId)} | ${escSlice(c.title, 80)} | ${esc(c.publicationDate || 'unknown')} | ${esc(c.source)} | 公开日 ≥ 本申请申请日（${esc(conflictBase)}）但缺申请日，无法判断是否构成抵触申请；不并入现有技术，请人工补查申请日 |`))
    push('')
    push('> 缺申请日的晚公开文献既不能当作现有技术参与 X/Y 评价，也不能直接认定为抵触申请；此处仅为单列线索。', '')
  }
  push('### B.2 公开日 unknown（不冒充合规现有技术）', '')
  if (undated?.length) {
    push('| # | 公开号/记录 | 标题 | 公开日 | 申请日 | 来源 | 说明 |')
    push('|---|---|---|---|---|---|---|')
    undated.forEach((c, i) => push(`| ${i + 1} | ${esc(c.publicationNumber || c.recordId)} | ${escSlice(c.title, 80)} | ${esc(c.publicationDate || 'unknown')} | ${esc(c.applicationDate || 'unknown')} | ${esc(c.source)} | ${esc(c.note)} |`))
    push('')
  } else {
    push('无。', '')
  }

  // ── C. 特征×证据矩阵 ──
  push('## C. 特征×证据矩阵', '')
  push(`状态图例：**命中**=候选权要/说明书/摘要中逐字出现该特征全文（允许 NFKC 与空白归一化；**仅大小写/去空白归一化后一致者降为「部分（归一化命中，需人工确认）」，不计入 X/Y**）；**部分**=关键词池重合 ≥50% 且 ≥2 个关键词（或归一化命中），**关键词部分命中仅为线索，不构成公开**；**未命中**=已取到原文但未找到（括号内关键词覆盖仅作人工复核线索，不构成公开）；**未核验**=未取到候选原文/未做详情对照（不表示不存在）。关键词按候选正文语言分池（中文正文只比中文关键词池、英文正文只比英文关键词池），两池不合并分母；关键词线索不计入 X/Y 的逐字覆盖率与 50% 门槛。`, '')
  if (features.length) {
    push('### C.1 独立权利要求特征（原文）', '')
    features.forEach((f) => push(`- **${esc(f.id)}**${f.core ? '（核心）' : ''}：${esc(f.text)}`))
    push('')
    push('### C.2 特征×候选 矩阵', '')
    const cols = matrix.map((m) => m.publicationNumber || m.recordId)
    if (cols.length) {
      push(`| 特征 | ${cols.map((c) => esc(c)).join(' | ')} |`)
      push(`|---|${cols.map(() => '---').join('|')}|`)
      for (const f of features) {
        const cells = matrix.map((m) => {
          const cell = m.features.find((x) => x.featureId === f.id)
          return esc(cellLabel(cell))
        })
        push(`| ${esc(f.id)} | ${cells.join(' | ')} |`)
      }
      const totals = matrix.map((m) => summaryCellText(m, totalFeatures, advice.candidateLabels?.[m.publicationNumber || m.recordId] || '—'))
      push(`| **汇总** | ${totals.join(' | ')} |`)
      push('')
      // C.2b 关键词线索（非公开结论）: highest-coverage features per candidate with
      // matched / missing keywords, capped for readability. NEVER counts toward X/Y.
      push('### C.2b 关键词线索（非公开结论；不计入 X/Y；按候选语言分池）', '')
      const maxClues = 8
      let clueRows = 0
      for (const m of matrix) {
        const pub = m.publicationNumber || m.recordId
        if (!m.detailAvailable) continue
        const withKw = (m.features || [])
          .filter((c) => (c.keywordCoverage || 0) > 0 || (c.matchedKeywords || []).length > 0)
          .sort((a, b) => (b.keywordCoverage || 0) - (a.keywordCoverage || 0) || String(a.featureId).localeCompare(String(b.featureId)))
        if (!withKw.length) continue
        clueRows++
        push(`- **${esc(pub)}**（已对照 ${m.summary?.comparedCount ?? (m.features || []).filter((c) => c.status !== 'unverified').length}/${totalFeatures} 项；关键词线索仅作检索/人工复核线索，不构成公开）`)
        for (const cell of withKw.slice(0, maxClues)) {
          const kd = keywordCounts(cell)
          const matched = fmtKeywordList(kd.matchedKeywords, 10) || '无'
          const missing = fmtKeywordList(kd.missingKeywords, 10) || '无'
          const ev = cell.evidence?.[0]
          const loc = ev ? (ev.claimNo ? `权利要求${ev.claimNo}` : ev.paraNo ? `说明书${ev.paraNo}` : ev.label || '') : ''
          push(`  - ${esc(cell.featureId)}：关键词覆盖 ${pct(cell.keywordCoverage)}%（${kd.matched}/${kd.total}${kd.pool ? `，${esc(kd.pool)} 池` : ''}；状态=${esc(cell.status)}）；命中词：${esc(matched)}；未命中词：${esc(missing)}${loc ? `；所在段：${esc(loc)}` : ''}`)
        }
        if (withKw.length > maxClues) push(`  - …其余 ${withKw.length - maxClues} 项见 \`matrix.json\` / \`matrix.csv\`。`)
      }
      if (clueRows === 0) push('（无关键词重合线索：所有已对照特征均无关键词池命中，或候选详情未取到。）')
      push('')
      push('> C.2b 仅展示关键词重合度，用于提示人工复核方向；关键词部分/未命中不等于公开或未公开，不进入 X/Y 的逐字覆盖率、50% 门槛或 A 类触发条件。', '')
      push('')
    } else {
      push('（无可对照候选：未取到任何候选详情/全文，或未检索到候选）', '')
    }
    push('### C.3 逐特征证据摘录（仅列命中/部分）', '')
    let evidenceCount = 0
    for (const m of matrix) {
      const pub = m.publicationNumber || m.recordId
      for (const cell of m.features) {
        if (cell.status !== 'hit' && cell.status !== 'partial') continue
        evidenceCount++
        const ev = cell.evidence[0]
        push(`- **${esc(pub)} × ${esc(cell.featureId)}**（${cell.status === 'hit' ? '命中' : '部分'}${ev?.claimNo ? `，权利要求${esc(ev.claimNo)}` : ev?.paraNo ? `，说明书${esc(ev.paraNo)}` : ''}${ev?.label ? `，${esc(ev.label)}` : ''}；${esc(ev?.matchType || '')}）`)
        push(`  - 原文摘录：「${esc(ev?.quote || '')}」`)
        const fetched = ev?.fetchedAt || m.fetchedAt
        const fetchedLabel = fetched ? fetched : m.origin === 'seed' || m.fetchedAtProvided === false ? 'seed（未提供抓取日）' : '—'
        push(`  - 来源：${esc(ev?.url || m.detailUrl || '—')}｜抓取日：${esc(fetchedLabel)}`)
        if (cell.status === 'partial') {
          if (ev?.kind === 'normalized') {
            push(`  - 说明：${esc(ev?.note || '仅大小写/去空白归一化后一致，非严格逐字命中；不计入 X/Y，需人工核对原文')}（关键词覆盖 ${Math.round((cell.keywordCoverage || 0) * 100)}%）。`)
          } else {
            push(`  - 说明：关键词重合 ${Math.round((cell.keywordCoverage || 0) * 100)}%（${esc((cell.matchedKeywords || []).join('、'))}）；${esc(ev?.note || '仅部分重合')}。`)
          }
        }
      }
      if (!m.detailAvailable) {
        push(`- **${esc(pub)}**：未取到原文/未做详情对照（${esc(m.reason || 'detail unavailable')}）→ 全特征标「未核验」，不填入证据。`)
      }
    }
    if (evidenceCount === 0) push('（无命中/部分证据；所有已对照候选均未命中，或候选详情未取到）')
    push('')
    push('> 证据仅为逐字文本重合线索；「未命中/未检索到」不等于「未公开/不存在」。定位（权项号/段落号）由页面结构解析得到，解析不到时仅给近似摘录并标注 container。', '')
  } else {
    push('未拆分出技术特征（缺少独立权利要求或 features_json），无法生成特征矩阵。', '')
  }
  push('')

  // ── D. 逐权项简评 ──
  push('## D. 逐权项简评（A22.2 新颖性 / A22.3 创造性，仅线索）', '')
  const claimNo = target.independentClaimNo || 1
  push(`### D.1 权利要求 ${claimNo}（独立权利要求）— A22.2 新颖性线索`, '')
  if (advice.xCandidates.length) {
    for (const pub of advice.xCandidates) {
      push(`- 候选 ${esc(pub)} 的权要/说明书/摘要中**逐字**出现权利要求 ${claimNo} 的全部 ${totalFeatures} 项特征（见 C 矩阵；逐字或 NFKC/空白归一化）。可作为 A22.2 新颖性审查的对比文件**候选**；是否构成相同主题、是否存在隐含公开/等同/排除项，需人工复核。`)
    }
  } else {
    push(`- 未检索到单篇逐字覆盖全部 ${totalFeatures} 项特征的候选；**A22.2 证据不足，需人工进一步检索或复核**（不代表具备新颖性）。`)
  }
  push('', `### D.2 权利要求 ${claimNo} — A22.3 创造性线索`, '')
  if (advice.yCandidates.length) {
    for (const y of advice.yCandidates) {
      push(`- 初步组合线索：主候选 **${esc(y.primary)}** 逐字命中 ${y.hits}/${totalFeatures} 项特征（≥50% 逐字门槛；关键词部分命中 ${y.partials} 项${y.partialFeatures?.length ? `：${esc(y.partialFeatures.join('、'))}` : ''}，不计入 50%）；未逐字命中特征可由 ${esc(y.complements.map((c) => `${c.featureId}←${c.candidates.join('/')}`).join('；'))} 补缺。可结合评估 A22.3（最接近现有技术 + 区别特征 + 结合启示）；**是否具有结合启示、是否属于公知常识需人工判断**。`)
    }
  } else if (advice.xCandidates.length) {
    push('- 已有单篇 X 类候选（见 D.1）；创造性可在此基础上人工评估是否存在区别特征及结合启示。')
  } else {
    push('- 未形成 Y 类组合候选；**A22.3 需人工进一步检索/评估**（不代表具备创造性）。')
  }
  const depCount = target.dependentClaimCount || 0
  push('', `### D.3 从属权利要求（${depCount} 项）`, '')
  const indepCount = Number(target.independentClaimCount) || 0
  const indepNos = Array.isArray(target.independentClaims)
    ? target.independentClaims.map((x) => (x && typeof x === 'object' ? x.no : x)).filter((x) => x !== undefined && x !== null)
    : []
  const unanalyzed = Array.isArray(target.unanalyzedIndependentClaims) ? target.unanalyzedIndependentClaims : []
  if (indepCount > 1 || unanalyzed.length || indepNos.length > 1) {
    const totalIndep = indepCount || indepNos.length
    push(`- **多独立权利要求提示**：检测到 ${totalIndep} 项独立权利要求${indepNos.length ? `（${indepNos.map((n) => esc(n)).join('、')}）` : ''}；本次仅自动分析权利要求 ${esc(claimNo)}。${unanalyzed.length ? `未自动分析的独立权利要求：${unanalyzed.map((n) => esc(n)).join('、')}（需人工另行拆分特征并检索/对照）。` : '其余独立权利要求未自动分析，需人工另行拆分特征并检索/对照。'}`)
  }
  push(depCount ? `- 本 MVP 仅自动分析独立权利要求 ${claimNo}；${depCount} 项从属权利要求未自动分析，请人工按其附加技术特征补充检索/对照。` : '- 未识别到从属权利要求（或未提供）。')
  push('')

  // ── E. 附带检查 ──
  push('## E. 附带检查（A26.3 充分公开 / A26.4 清楚性·支持）', '')
  push('- **A26.3 充分公开：需人工复核 / 未自动判定。** 本插件不自动判断说明书是否清楚、完整公开到所属领域技术人员能够实现；请人工核对实施例、技术手段、效果数据与权利要求覆盖范围。')
  push('- **A26.4 清楚性/支持：需人工复核 / 未自动判定。** 本插件不自动判断权利要求是否清楚、是否以说明书为依据；请人工核对术语、引用关系、必要技术特征与概括范围。')
  push('- 可人工关注（仅提示，非结论）：权利要求中的相对性/功能性限定是否有定义；独立权利要求是否缺少必要技术特征；从属权利要求引用是否清楚；说明书实施例是否支持上位概括。')
  push('')

  // ── F. 检索覆盖与局限 ──
  push('## F. 检索覆盖、局限与审计', '')
  push('### F.1 各检索源状态', '')
  push('| 源 | 启用 | 状态 | 请求数 | 命中数 | 耗时(ms) | 说明 |')
  push('|---|---|---|---|---|---|---|')
  for (const [name, s] of Object.entries(sourceStatus || {})) {
    push(`| ${esc(name)} | ${s.enabled ? '是' : '否'} | ${esc(statusLabel(s.status))} | ${s.requests ?? 0} | ${s.hits ?? 0} | ${s.durationMs ?? '—'} | ${escSlice(s.note || '', 160)} |`)
  }
  push('')
  push('### F.2 检索式与执行统计', '')
  push('| ID | 类型 | 检索式 | 语言 | 分类号 | 执行源 | 命中 |')
  push('|---|---|---|---|---|---|---|')
  for (const q of queriesBundle.queries) {
    const used = queriesExecuted.filter((e) => e.queryId === q.id)
    const srcs = used.map((e) => `${e.source}:${e.status}(${e.hits}${e.tries ? `/尝试${e.tries}` : ''})`).join('、') || '—'
    push(`| ${esc(q.id)} | ${esc(q.label)} | ${escSlice(q.text, 120)} | ${esc(q.language)} | ${esc((q.classification || []).join(' '))} | ${esc(srcs)} | ${used.reduce((a, e) => a + (e.hits || 0), 0)} |`)
  }
  push('')
  push('### F.3 隐私与外发审计', '')
  push(`- 隐私模式：${esc(privacy.mode)}；localOnly=${privacy.localOnly}；原因：${esc((privacy.reasons || []).join('、'))}；外呼请求数：**${privacy.outboundRequests}**（含失败/重试尝试；strict 必须为 0）。`)
  if (privacy.audit?.length) {
    push('- 外发明细（仅派生检索词/分类号/公开号，不含权利要求/说明书全文）：')
    for (const a of privacy.audit.slice(0, 30)) {
      const statusPart = a.status ? `｜HTTP ${a.status}` : ''
      const errPart = a.error ? `｜${esc(a.error)}` : ''
      push(`  - ${esc(a.at)}｜${esc(a.source)}｜${esc(a.url || '—')}｜queryHash=${esc(a.queryHash || '—')}${statusPart}${errPart}`)
    }
    if (privacy.audit.length > 30) push(`  - …其余 ${privacy.audit.length - 30} 条见 manifest.json`)
  } else {
    push('- 外发明细：无（0 条）。')
  }
  if (target.source === 'file') push(`- 本地解析：文件 ${esc(target.fileName || '')}（${target.bytes ?? '?'} bytes，sha256=${esc(target.sha256 || '—')}），未上传原始文件字节；仅派生检索词用于外部检索。`)
  push('')
  push('### F.4 已知局限', '')
  push('- Google Patents `/xhr/query` 与详情页为**非官方网页接口**，可能 503/限流/改版；实测「公开号/编号查询」可用、关键词 `/xhr/query` 可能被 503 反自动化拦截。遇到 503 反自动化 HTML 时本次运行对该源**熔断**（不重试、不继续后续查询），其它源照常执行；建议改用官方 `web_search`/OpenAlex 并以 `seed_hits` 传入，或稍后重试。')
  push('- `googlePatents` 详情页公开日优先取 `citation_publication_date`/`itemprop=publicationDate`（`DC.date` 仅兜底），并解析优先权日/申请日；真实页面的 HTML 解析仍可能因改版失真，需以官方公报为准。')
  push('- `privacyMode=strict` 对 `patent_review`/`patent_compare`/`patent_parse`/`patent_search`/`patent_get`/`patent_expand`/`patent_config test` 均生效：仅读本地缓存/本地解析/seed_hits，零外呼；绕过离线参数会触发 `PRIVACY_VIOLATION`。')
  push('- `localCn` 为占位：未接入 CNIPA 全量数据/本地 SQLite FTS；strict/离线时通常没有可用对比文件库，插件**不会自动降级联网**。')
  push('- `webSearch`：插件内直接调用 DSH 官方 `web.search`；若当前 profile 无可用 provider 则报 `not_configured`，可由主智能体先 `web_search` 并以 `seed_hits` 传入。')
  push('- OpenAlex 为 NPL 线索（免 key 共享日额度，可能 401/429 降级）；USPTO/EPO OPS 为按接口文档的尽力实现（字段命名空间做了兼容，但尚无真实凭据实测），未配置凭据时不发起请求；EPO OPS 无中国全文。')
  push('- 同族去重基于 familyId/family_metadata/详情页 Family 链接/号码前缀的并查集规则，跨局同族可能识别不全；保留最早公开日。Google xhr 真实结果通常不含 IPC/CPC，分类匹配可能为 0。')
  push('- 证据对照仅逐字子串（逐字或 NFKC/空白归一化；仅大小写/去空白归一化一致者标「部分（归一化命中）」，不计入 X/Y）与关键词部分命中；不做语义、等同或隐含公开判断；未取到原文的候选一律标「未核验」。')
  push('- 公开日缺失/仅有年份的候选单列、不参与 X/Y；公开日等于 cutoff 的不算现有技术；抵触申请按「同国（默认 CN）、申请日 < 本申请申请日、公开日 ≥ 本申请申请日」单列，缺本申请申请日时以 cutoff 近似并标注；不同国家/地区申请在先公开在后的文献不混入本国抵触申请。')
  push('- 外呼审计按实际尝试次数记录（含失败/重试）；`seed_hits` 未提供 `fetchedAt` 时报告标「seed（未提供抓取日）」，不冒充当前抓取。')
  push('- 法律状态/审查过程以 CNIPA 官方登记/公报为准；Google Patents Legal 仅二次加工。')
  push('')
  push('### F.5 耗时与版本审计', '')
  if (timings) push(`- 耗时：解析 ${timings.parseMs ?? 0}ms；特征/检索式 ${timings.featuresMs ?? 0}ms；检索 ${timings.searchMs ?? 0}ms；详情 ${timings.detailMs ?? 0}ms；证据对照 ${timings.evidenceMs ?? 0}ms；报告 ${timings.reportMs ?? 0}ms；合计 ${timings.totalMs ?? 0}ms。`)
  push(`- 版本：插件 ${esc(PLUGIN_NAME)} v${esc(PLUGIN_VERSION)}；解析/规则 ${esc(RULES_VERSION)}；特征/检索式 ${esc(FEATURE_RULES_VERSION)}；Node ${esc(process.version)}；报告格式 report-v1；隐私规则 privacy-v1；证据匹配 evidence-v1。`)
  if (manifest?.files) push(`- 产物：${Object.keys(manifest.files).map((f) => `\`${esc(f)}\``).join('、')}。`)
  if (warnings?.length) {
    push('- 警告：')
    for (const w of warnings) push(`  - ${esc(w)}`)
  }
  push('')

  // ── G. 人工复核清单 ──
  push('## G. 人工复核清单', '')
  const checks = [
    `核对 cutoff（${esc(cutoff.date || '缺失')}）与申请日/优先权日：确认最早优先权日与申请日都已核实（当前来源：${esc(cutoff.source)}；抵触申请基准日 ${esc(conflictBase)}，${esc(conflictBaseSource)}）。`,
    '逐篇核对候选公开日、申请日、优先权日与同族关系（以官方公报/登记簿为准）；确认公开日早于 cutoff。',
    `核对抵触申请候选（B.1）：是否同国（${esc(conflictCountry)}）、申请日是否早于本申请申请日、公开日是否在本申请申请日当日或之后；缺申请日的候选需补查。`,
    '复核独立权利要求特征拆分 F1..Fn（可在 features_json 中人工精修后重跑）；确认未引入权利要求没有的特征。',
    '逐条核对 C 矩阵证据摘录与原文（权项号/段落号/URL/抓取日）；确认逐字命中、归一化命中与部分命中未被误读为法律结论。',
    '对 X 候选评估：是否单篇公开全部特征、是否同一技术领域/相同主题、是否存在隐含公开或等同。',
    '对 Y 组合评估：区别特征、最接近现有技术、结合启示与公知常识（D.2 仅为线索）。',
    'A26.3 充分公开 / A26.4 清楚性与支持：人工逐项审查（E 未自动判定）。',
    '核对检索式与数据源覆盖（F）：是否需要补充 CNIPA 官方检索、商业库、英文/外文全文或非专利文献。',
    '核实法律状态与审查过程（以 CNIPA 专利登记簿/审查信息查询为准）；本报告不替代官方结论。',
    '签字/复核人：____________________　日期：____________',
  ]
  checks.forEach((c) => push(`- [ ] ${c}`))
  push('')

  // ── Disclaimer ──
  push('---', '', `**${DISCLAIMER}**`, '')
  return lines.join('\n')
}
