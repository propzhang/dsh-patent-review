/**
 * Markdown / CSV report rendering (sections A–G + audit) for a patent review run.
 * All statements are drafts for human review; no legal conclusion is asserted.
 */

import { DISCLAIMER, PLUGIN_NAME, PLUGIN_VERSION, RULES_VERSION } from './util.js'
import { FEATURE_RULES_VERSION } from './features.js'

function esc(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

function statusLabel(s) {
  const map = {
    ok: 'ok',
    disabled: 'disabled（已关闭/隐私拦截）',
    not_configured: 'not_configured（未配置）',
    not_available: 'not_available（未接入）',
    error: 'error（失败）',
    timeout: 'timeout（超时）',
    no_results: 'no_results（无命中）',
  }
  return map[s] || s || '—'
}

function cellLabel(cell) {
  if (!cell) return '未核验'
  if (cell.status === 'hit') {
    const ev = cell.evidence?.[0]
    const loc = ev ? (ev.claimNo ? `权${ev.claimNo}` : ev.paraNo ? ev.paraNo : ev.label || '') : ''
    return `命中${loc ? `（${loc}）` : ''}`
  }
  if (cell.status === 'partial') return `部分（关键词 ${Math.round((cell.keywordCoverage || 0) * 100)}%）`
  if (cell.status === 'unverified') return '未核验'
  return '未命中'
}

export function candidatesCsv(candidates) {
  const header = ['rank', 'publicationNumber', 'title', 'applicant', 'publicationDate', 'applicationDate', 'priorityDate', 'source', 'score', 'coverage', 'hits', 'partials', 'adviceLabel', 'dateStatus', 'url']
  const rows = [header.join(',')]
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`
  candidates.forEach((c, i) => {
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
      ].join(','),
    )
  })
  return rows.join('\n') + '\n'
}

export function renderReport(ctx) {
  const {
    runId,
    generatedAt,
    target,
    cutoff,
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
  push(
    '# 专利审查检索报告（草稿）',
    '',
    `> **${DISCLAIMER}**`,
    '',
    `- 生成时间：${generatedAt}`,
    `- run_id：\`${runId}\`｜插件：${PLUGIN_NAME} v${PLUGIN_VERSION}｜规则：${RULES_VERSION} / ${FEATURE_RULES_VERSION}`,
    `- 审查对象：${target.publicationNumber || target.applicationNumber || target.fileName || target.sourceKind || '(未知)'}${target.title ? `《${esc(target.title)}》` : ''}`,
    `- 检索截止日（cutoff）：**${cutoff.date || '缺失'}**（来源：${cutoff.source}${cutoff.warning ? `；警告：${cutoff.warning}` : ''}）`,
    `- 隐私模式：**${privacy.mode}**（${privacy.localOnly ? '本地零外网' : '已公开标准模式'}；原因：${privacy.reasons.join('、')}）；本次外呼请求数：**${privacy.outboundRequests}**`,
    `- 独立权利要求特征数：${totalFeatures}（来源：${featuresSource}）；检索式 ${queriesBundle.queries.length} 组`,
    '',
  )

  // ── A. 初步结论草稿 ──
  push('## A. 初步结论草稿（建议草稿，需人工复核）', '')
  if (needsInput?.length) {
    push(`> **需要补充输入后再检索**：${needsInput.join('；')}`, '')
  }
  if (!candidates.length && !(conflictApplications || []).length && !(conflictUnknown || []).length && !(undated || []).length) {
    push(`- 本次**未检索到**可参与评价的现有技术候选（不代表不存在对比文件，也不代表本申请具备新颖性/创造性）。`)
    if (privacy.localOnly) push('- 当前为 strict/离线模式：插件未发起任何外网检索；可启用本地库、提供已公开文本到标准模式，或由人工检索。')
  } else {
    push(`- 初步标签（草稿）：**${advice.label === 'none' ? '证据不足/未形成 X/Y/A' : advice.label}**。${advice.summary}`)
    if (advice.xCandidates.length) {
      push(`- X 类候选（单篇逐字覆盖全部 ${totalFeatures} 项特征）：
${advice.xCandidates.map((p) => `  - ${p}`).join('\n')}`)
    }
    if (advice.yCandidates.length) {
      for (const y of advice.yCandidates) {
        push(`- Y 类候选（需组合）：主候选 ${y.primary}（逐字命中 ${y.hits}/${totalFeatures}，部分 ${y.partials}）；补缺：${y.complements.map((c) => `${c.featureId} ← ${c.candidates.join('、')}`).join('；')}。`)
      }
    }
    if (!advice.xCandidates.length && !advice.yCandidates.length) {
      push(`- 未形成单篇 X 或组合 Y 候选；A 类背景/最接近现有技术候选：${advice.aCandidates.length ? advice.aCandidates.join('、') : '无'}。`)
    }
    push('')
    push(`- **仅作线索**：单篇覆盖仅基于逐字文本对照（归一化空白），未评估等同、隐含公开、结合启示与公知常识；不得据此直接认定新颖性/创造性。`)
    if ((conflictApplications || []).length) push(`- 抵触申请候选（单列，不参与 X/Y）：${conflictApplications.map((c) => c.publicationNumber || c.recordId).join('、')}（详见 B.1）。`)
    if ((conflictUnknown || []).length) push(`- 公开日 ≥ cutoff 但缺申请日、无法判断是否构成抵触申请：${conflictUnknown.map((c) => c.publicationNumber || c.recordId).join('、')}（单列待人工核对，详见 B.1.1）。`)
  }
  push('')

  // ── B. 候选对比文件表 ──
  push('## B. 候选对比文件表', '')
  push(`按 cutoff（${cutoff.date || '—'}）过滤并同族去重后，合格现有技术候选 ${candidates.length} 篇（公开日早于 cutoff）；其中取前 ${matrix.length} 篇做详情/全文对照。`, '')
  if (candidates.length) {
    push('| # | 公开号/记录 | 标题 | 申请人 | 公开日 | 申请日 | 优先权日 | 来源 | 得分 | 覆盖（命中/部分/总） | 标签 |')
    push('|---|---|---|---|---|---|---|---|---|---|---|')
    candidates.forEach((c, i) => {
      push(`| ${i + 1} | ${esc(c.publicationNumber || c.recordId)} | ${esc(c.title).slice(0, 80)} | ${esc(c.applicant).slice(0, 40)} | ${c.publicationDate || 'unknown'} | ${c.applicationDate || 'unknown'} | ${c.priorityDate || 'unknown'} | ${esc(c.source)} | ${c.score ?? '—'} | ${c.hits ?? '—'}/${c.partials ?? '—'}/${totalFeatures} | ${esc(c.adviceLabel || '—')} |`)
    })
    push('')
    if (duplicates?.length) {
      push(`- 同族/同号合并：${duplicates.length} 条（保留最早公开）；明细见 \`candidates.json\` 的 \`duplicates\`。`)
    }
    if (excluded?.length) {
      push(`- 因公开日 ≥ cutoff 且非抵触申请而排除：${excluded.length} 条（${excluded.slice(0, 8).map((e) => `${e.publicationNumber || e.recordId}:${e.publicationDate || 'unknown'}`).join('、')}${excluded.length > 8 ? ' 等' : ''}）。`)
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
      push(`| ${i + 1} | ${esc(c.publicationNumber || c.recordId)} | ${esc(c.title).slice(0, 80)} | ${c.applicationDate || 'unknown'} | ${c.publicationDate || 'unknown'} | ${esc(c.source)} | 申请日 < cutoff 且 公开日 ≥ cutoff，请人工复核是否构成抵触申请 |`)
    })
    push('')
    push('> 抵触申请仅可能影响新颖性判断，不能与现有技术组合评价创造性；本表仅为日期规则筛出的线索，构成与否需人工核对申请日/公开日与同族。', '')
  } else {
    push('无（未发现同时满足「申请日 < cutoff 且 公开日 ≥ cutoff」的候选；缺申请日的候选不会冒充抵触申请）。', '')
  }
  if (conflictUnknown?.length) {
    push('### B.1.1 抵触申请待确认（公开日 ≥ cutoff 但缺申请日，单列）', '')
    push('| # | 公开号/记录 | 标题 | 公开日 | 来源 | 说明 |')
    push('|---|---|---|---|---|---|')
    conflictUnknown.forEach((c, i) => push(`| ${i + 1} | ${esc(c.publicationNumber || c.recordId)} | ${esc(c.title).slice(0, 80)} | ${c.publicationDate || 'unknown'} | ${esc(c.source)} | 公开日 ≥ cutoff 但缺申请日，无法判断是否构成抵触申请；不并入现有技术，请人工补查申请日 |`))
    push('')
    push('> 缺申请日的晚公开文献既不能当作现有技术参与 X/Y 评价，也不能直接认定为抵触申请；此处仅为单列线索。', '')
  }
  push('### B.2 公开日 unknown（不冒充合规现有技术）', '')
  if (undated?.length) {
    push('| # | 公开号/记录 | 标题 | 公开日 | 申请日 | 来源 | 说明 |')
    push('|---|---|---|---|---|---|---|')
    undated.forEach((c, i) => push(`| ${i + 1} | ${esc(c.publicationNumber || c.recordId)} | ${esc(c.title).slice(0, 80)} | ${c.publicationDate || 'unknown'} | ${c.applicationDate || 'unknown'} | ${esc(c.source)} | ${esc(c.note)} |`))
    push('')
  } else {
    push('无。', '')
  }

  // ── C. 特征×证据矩阵 ──
  push('## C. 特征×证据矩阵', '')
  push(`状态图例：**命中**=候选权要/说明书/摘要中逐字出现该特征全文（允许 NFKC 与空白归一化）；**部分**=仅关键词重合 ≥50% 且 ≥2 个关键词，不构成公开结论；**未命中**=已取到原文但未找到；**未核验**=未取到候选原文/未做详情对照（不表示不存在）。`, '')
  if (features.length) {
    push('### C.1 独立权利要求特征（原文）', '')
    features.forEach((f) => push(`- **${f.id}**${f.core ? '（核心）' : ''}：${esc(f.text)}`))
    push('')
    push('### C.2 特征×候选 矩阵', '')
    const cols = matrix.map((m) => m.publicationNumber || m.recordId)
    if (cols.length) {
      push(`| 特征 | ${cols.map((c) => esc(c)).join(' | ')} |`)
      push(`|---|${cols.map(() => '---').join('|')}|`)
      for (const f of features) {
        const cells = matrix.map((m) => {
          const cell = m.features.find((x) => x.featureId === f.id)
          return cellLabel(cell)
        })
        push(`| ${f.id} | ${cells.join(' | ')} |`)
      }
      const totals = matrix.map((m) => `覆盖 ${m.summary.hits} 命中 + ${m.summary.partials} 部分 / ${totalFeatures}；标签 ${advice.candidateLabels[m.publicationNumber || m.recordId] || '—'}`)
      push(`| **汇总** | ${totals.join(' | ')} |`)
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
        push(`- **${pub} × ${cell.featureId}**（${cell.status === 'hit' ? '命中' : '部分'}${ev?.claimNo ? `，权利要求${ev.claimNo}` : ev?.paraNo ? `，说明书${ev.paraNo}` : ''}${ev?.label ? `，${ev.label}` : ''}；${ev?.matchType || ''}）`)
        push(`  - 原文摘录：「${esc(String(ev?.quote || '').slice(0, 500))}」`)
        push(`  - 来源：${ev?.url || m.detailUrl || '—'}｜抓取日：${ev?.fetchedAt || m.fetchedAt || '—'}`)
        if (cell.status === 'partial') push(`  - 说明：关键词重合 ${Math.round((cell.keywordCoverage || 0) * 100)}%（${(cell.matchedKeywords || []).join('、')}）；${ev?.note || '仅部分重合'}。`)
      }
      if (!m.detailAvailable) {
        push(`- **${pub}**：未取到原文/未做详情对照（${m.reason || 'detail unavailable'}）→ 全特征标「未核验」，不填入证据。`)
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
      push(`- 候选 ${pub} 的权要/说明书/摘要中**逐字**出现权利要求 ${claimNo} 的全部 ${totalFeatures} 项特征（见 C 矩阵）。可作为 A22.2 新颖性审查的对比文件**候选**；是否构成相同主题、是否存在隐含公开/等同/排除项，需人工复核。`)
    }
  } else {
    push(`- 未检索到单篇逐字覆盖全部 ${totalFeatures} 项特征的候选；**A22.2 证据不足，需人工进一步检索或复核**（不代表具备新颖性）。`)
  }
  push('', `### D.2 权利要求 ${claimNo} — A22.3 创造性线索`, '')
  if (advice.yCandidates.length) {
    for (const y of advice.yCandidates) {
      push(`- 初步组合线索：主候选 **${y.primary}** 逐字命中 ${y.hits}/${totalFeatures} 项特征（部分 ${y.partials} 项）；未命中特征可由 ${y.complements.map((c) => `${c.featureId}←${c.candidates.join('/')}`).join('；')} 补缺。可结合评估 A22.3（最接近现有技术 + 区别特征 + 结合启示）；**是否具有结合启示、是否属于公知常识需人工判断**。`)
    }
  } else if (advice.xCandidates.length) {
    push('- 已有单篇 X 类候选（见 D.1）；创造性可在此基础上人工评估是否存在区别特征及结合启示。')
  } else {
    push('- 未形成 Y 类组合候选；**A22.3 需人工进一步检索/评估**（不代表具备创造性）。')
  }
  const depCount = target.dependentClaimCount || 0
  push('', `### D.3 从属权利要求（${depCount} 项）`, '')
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
    push(`| ${name} | ${s.enabled ? '是' : '否'} | ${statusLabel(s.status)} | ${s.requests ?? 0} | ${s.hits ?? 0} | ${s.durationMs ?? '—'} | ${esc(s.note || '').slice(0, 160)} |`)
  }
  push('')
  push('### F.2 检索式与执行统计', '')
  push('| ID | 类型 | 检索式 | 语言 | 分类号 | 执行源 | 命中 |')
  push('|---|---|---|---|---|---|---|')
  for (const q of queriesBundle.queries) {
    const used = queriesExecuted.filter((e) => e.queryId === q.id)
    const srcs = used.map((e) => `${e.source}:${e.status}(${e.hits})`).join('、') || '—'
    push(`| ${q.id} | ${esc(q.label)} | ${esc(q.text).slice(0, 120)} | ${q.language} | ${esc((q.classification || []).join(' '))} | ${esc(srcs)} | ${used.reduce((a, e) => a + (e.hits || 0), 0)} |`)
  }
  push('')
  push('### F.3 隐私与外发审计', '')
  push(`- 隐私模式：${privacy.mode}；localOnly=${privacy.localOnly}；原因：${privacy.reasons.join('、')}；外呼请求数：**${privacy.outboundRequests}**（strict 必须为 0）。`)
  if (privacy.audit?.length) {
    push('- 外发明细（仅派生检索词/分类号/公开号，不含权利要求/说明书全文）：')
    for (const a of privacy.audit.slice(0, 30)) {
      push(`  - ${a.at}｜${a.source}｜${a.url || '—'}｜queryHash=${a.queryHash || '—'}`)
    }
    if (privacy.audit.length > 30) push(`  - …其余 ${privacy.audit.length - 30} 条见 manifest.json`)
  } else {
    push('- 外发明细：无（0 条）。')
  }
  if (target.source === 'file') push(`- 本地解析：文件 ${target.fileName || ''}（${target.bytes ?? '?'} bytes，sha256=${target.sha256 || '—'}），未上传原始文件字节；仅派生检索词用于外部检索。`)
  push('')
  push('### F.4 已知局限', '')
  push('- Google Patents `/xhr/query` 与详情页为**非官方网页接口**，可能 503/限流/改版；本插件只做单件、低频、缓存、退避重试，不保证每次可用。')
  push('- `localCn` 为占位：未接入 CNIPA 全量数据/本地 SQLite FTS；strict/离线时通常没有可用对比文件库，插件**不会自动降级联网**。')
  push('- `webSearch`：插件内直接调用 DSH 官方 `web.search`；若当前 profile 无可用 provider 则报 `not_configured`，可由主智能体先 `web_search` 并以 `seed_hits` 传入。')
  push('- OpenAlex 为 NPL 线索（免 key 共享日额度，可能 401/429 降级）；USPTO/EPO OPS 为按接口文档的尽力实现，未配置凭据时不发起请求；EPO OPS 无中国全文。')
  push('- 同族去重基于 familyId/详情页 Family 链接/号码前缀的并查集规则，跨局同族可能识别不全；保留最早公开日。')
  push('- 证据对照仅逐字子串（NFKC/空白归一化）与关键词部分命中；不做语义、等同或隐含公开判断；未取到原文的候选一律标「未核验」。')
  push('- 公开日缺失/仅有年份的候选单列、不参与 X/Y；公开日等于 cutoff 的不算现有技术；抵触申请按日期规则单列。')
  push('- 法律状态/审查过程以 CNIPA 官方登记/公报为准；Google Patents Legal 仅二次加工。')
  push('')
  push('### F.5 耗时与版本审计', '')
  if (timings) push(`- 耗时：解析 ${timings.parseMs ?? 0}ms；特征/检索式 ${timings.featuresMs ?? 0}ms；检索 ${timings.searchMs ?? 0}ms；详情 ${timings.detailMs ?? 0}ms；证据对照 ${timings.evidenceMs ?? 0}ms；报告 ${timings.reportMs ?? 0}ms；合计 ${timings.totalMs ?? 0}ms。`)
  push(`- 版本：插件 ${PLUGIN_NAME} v${PLUGIN_VERSION}；解析/规则 ${RULES_VERSION}；特征/检索式 ${FEATURE_RULES_VERSION}；Node ${process.version}；报告格式 report-v1；隐私规则 privacy-v1；证据匹配 evidence-v1。`)
  if (manifest?.files) push(`- 产物：${Object.keys(manifest.files).map((f) => `\`${f}\``).join('、')}。`)
  if (warnings?.length) {
    push('- 警告：')
    for (const w of warnings) push(`  - ${w}`)
  }
  push('')

  // ── G. 人工复核清单 ──
  push('## G. 人工复核清单', '')
  const checks = [
    `核对 cutoff（${cutoff.date || '缺失'}）与申请日/优先权日：确认最早优先权日与申请日都已核实（当前来源：${cutoff.source}）。`,
    '逐篇核对候选公开日、申请日、优先权日与同族关系（以官方公报/登记簿为准）；确认公开日早于 cutoff。',
    '核对抵触申请候选（B.1）：申请日是否早于 cutoff、公开日是否在 cutoff 当日或之后；缺申请日的候选需补查。',
    '复核独立权利要求特征拆分 F1..Fn（可在 features_json 中人工精修后重跑）；确认未引入权利要求没有的特征。',
    '逐条核对 C 矩阵证据摘录与原文（权项号/段落号/URL/抓取日）；确认逐字命中与部分命中未被误读为法律结论。',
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
