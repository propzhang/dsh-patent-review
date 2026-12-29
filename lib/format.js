/**
 * Human/agent-readable text renderers for tool results and command output.
 * Summaries never include full claim text or secrets.
 */

import { DISCLAIMER, PLUGIN_VERSION, truncate } from './util.js'

function proxySummary(result) {
  const c = result.config?.proxy || {}
  const resolved = result.proxy?.resolved || null
  const mode = c.mode || 'auto'
  const route = resolved && resolved.via && resolved.via !== 'unresolved' ? resolved : null
  const routeText = route
    ? `当前路由=${route.via}${route.proxyHost ? ` ${route.proxyHost}` : ''}${route.source ? `（${route.source}）` : ''}`
    : '当前路由=未解析（首次外呼/测试时确定）'
  const err = resolved?.error?.message ? `；${truncate(resolved.error.message, 160)}` : ''
  return `模式=${mode}${c.url ? ` 地址=${c.url}` : ''}${c.noProxy ? ` 不走代理=${truncate(c.noProxy, 120)}` : ''}｜凭据=${result.credentials?.proxy?.configured ? '已配置' : '未配置'}｜${routeText}${mode === 'auto' && !route ? '（auto：环境变量→Windows 系统代理→直连）' : ''}${err}`
}

const STATUS_CN = {
  ok: 'ok',
  disabled: 'disabled',
  not_configured: 'not_configured',
  not_available: 'not_available',
  error: 'error',
  timeout: 'timeout',
  blocked: 'blocked',
  no_results: 'no_results',
}

function sourceLine(sourceStatus) {
  return Object.entries(sourceStatus || {})
    .map(([name, s]) => `${name}:${STATUS_CN[s.status] || s.status}${s.hits ? `(${s.hits})` : ''}${s.requests ? `[req ${s.requests}]` : ''}${s.durationMs !== undefined ? ` ${s.durationMs}ms` : ''}`)
    .join('；')
}

export function formatReviewSummary(result) {
  if (result.needsInput?.length) {
    return [
      '【专利审查】需要补充信息，尚未执行检索：',
      ...result.needsInput.map((x) => `- ${x}`),
      '',
      '请向用户确认后重试（不会默认使用今天作为 cutoff，也不会编造对比文件）。',
      DISCLAIMER,
    ].join('\n')
  }
  const lines = []
  const t = result.target || {}
  const cutoff = result.cutoff || {}
  const priv = result.privacy || {}
  const advice = result.advice || {}
  const matrix = result.matrix || []
  const cands = result.candidates || []
  lines.push(`【专利审查报告草稿】${t.publicationNumber || t.applicationNumber || t.fileName || '专利'}${t.title ? `《${truncate(t.title, 60)}》` : ''}｜run=${result.runId}`)
  lines.push(`- cutoff=${cutoff.date}（${cutoff.source}）｜隐私=${priv.mode}${priv.localOnly ? '（本地零外网）' : '（已公开标准模式）'}｜外呼请求=${priv.outboundRequests}｜特征=${result.features?.length ?? 0}（${result.featuresSource}）｜检索式=${result.queries?.queries?.length ?? 0} 组｜耗时=${result.timings?.totalMs ?? '?'}ms`)
  lines.push(`- 源状态：${sourceLine(result.sourceStatus)}`)
  if (result.conflictApplications?.length) lines.push(`- 抵触申请候选（单列，不参与 X/Y）：${result.conflictApplications.map((c) => c.publicationNumber || c.recordId).join('、')}`)
  if (result.conflictUnknown?.length) lines.push(`- 抵触申请待确认（公开日 ≥ 本申请申请日但缺申请日，单列）：${result.conflictUnknown.map((c) => c.publicationNumber || c.recordId).join('、')}`)
  if (result.undated?.length) lines.push(`- 公开日 unknown（不冒充合规现有技术）：${result.undated.map((c) => c.publicationNumber || c.recordId).join('、')}`)
  if (cands.length) {
    lines.push(`- 合格现有技术候选 ${cands.length} 篇（按得分排序，前 ${cands.length} 篇；详情对照 ${matrix.length} 篇；X/Y 仅按逐字或 NFKC/空白归一化命中计）：`)
    const top = cands.slice(0, 8)
    top.forEach((c, i) => {
      const id = c.publicationNumber || c.recordId
      const tag = advice.candidateLabels?.[id] || c.adviceLabel || '—'
      const cover = c.detailed ? `覆盖 ${c.hits ?? 0}命中/${c.partials ?? 0}部分/${result.features?.length ?? 0}` : '未取详情/未核验'
      lines.push(`  ${i + 1}. ${id}｜${truncate(c.title || '', 46)}｜公开 ${c.publicationDate || 'unknown'}｜${c.source}｜分 ${c.score ?? '—'}｜${cover}｜${tag}`)
    })
    if (cands.length > 8) lines.push(`  …其余 ${cands.length - 8} 篇见报告`)
  } else {
    lines.push('- 未检索到可参与评价的现有技术候选（不代表不存在对比文件，也不代表具备新颖性/创造性）。')
  }
  const label = advice.label && advice.label !== 'none' ? advice.label : '证据不足/未形成 X/Y/A'
  lines.push(`- 初步建议标签（草稿）：${label}。${advice.summary || ''}`)
  if (advice.yCandidates?.length) {
    for (const y of advice.yCandidates) lines.push(`  · Y 组合：${y.primary}（逐字 ${y.hits}/${result.features?.length ?? 0}，≥50%；部分 ${y.partials}${y.partialFeatures?.length ? `：${y.partialFeatures.join('、')}` : ''}，不计入 50%）+ 补缺 ${y.complements.map((c) => `${c.featureId}←${c.candidates.join('/')}`).join('；')}`)
  }
  const unverified = matrix.filter((m) => !m.detailAvailable).length
  if (unverified) lines.push(`- 注意：${unverified} 篇候选未取到原文/未做详情对照，全部特征标「未核验」，未编造证据。`)
  lines.push('- A22.2/A22.3 仅为线索；A26.3/A26.4 需人工复核/未自动判定（详见报告 E 节）。')
  lines.push(`- 报告目录：${result.reportDir}`)
  lines.push(`- 文件：${(result.files || []).join('、') || 'report.md'}（另有 manifest.json / audit.jsonl）`)
  if (result.warnings?.length) lines.push(`- 警告：${result.warnings.slice(0, 4).join('；')}`)
  lines.push(DISCLAIMER)
  return lines.join('\n')
}

export function formatParseText({ parsed, cutoff, privacy, features, featuresSource, queries }) {
  const lines = []
  const p = parsed || {}
  lines.push(`【专利解析】${p.publicationNumber || p.applicationNumber || p.source?.fileName || '(未识别公开号)'}${p.title ? `《${truncate(p.title, 60)}》` : ''}｜来源=${p.source?.kind || 'text'}${p.source?.fileName ? `:${p.source.fileName}` : ''}｜解析器=${p.source?.parser || 'rules'}`)
  lines.push(`- 公开号：${p.publicationNumber || '缺失'}（${p.publicationNumberSource || '—'}）｜申请号：${p.applicationNumber || '缺失'}`)
  lines.push(`- 申请日：${p.applicationDate || '缺失'}｜优先权日：${p.priorityDate || '缺失'}｜公开日：${p.publicationDate || '缺失'}`)
  lines.push(`- 申请人：${p.applicant || '缺失'}｜发明人：${p.inventor || '缺失'}`)
  lines.push(`- IPC：${(p.ipc || []).join(' ') || '缺失'}｜CPC：${(p.cpc || []).join(' ') || '缺失'}`)
  lines.push(`- 权利要求：${p.claims?.length || 0} 项（独立 ${p.independentClaims?.length || 0} / 从属 ${p.dependentClaims?.length || 0}）｜说明书：${p.descriptionChars || 0} 字符｜摘要：${p.abstract ? '有' : '缺失'}`)
  lines.push(`- cutoff：${cutoff?.date || '缺失'}（来源 ${cutoff?.source || 'missing'}）${cutoff?.missing ? ' → **缺失，需向用户询问，不默认今天**' : ''}`)
  lines.push(`- 隐私判定：${privacy?.mode}（${(privacy?.reasons || []).join('、')}）；公开状态=${privacy?.publicationStatus || p.publicationStatus || 'unknown'}`)
  if (p.missing?.length) lines.push(`- 缺失字段：${p.missing.join('、')}（缺失不编造）`)
  if (p.warnings?.length) lines.push(`- 提示：${p.warnings.join('；')}`)
  if (features?.length) {
    lines.push(`- 特征（${featuresSource}，${features.length} 项）：`)
    features.forEach((f) => lines.push(`  ${f.id}${f.core ? '（核心）' : ''}：${truncate(f.text, 140)}`))
  } else {
    lines.push('- 特征：未拆出（缺权利要求；可提供含权利要求的文本/Word/XML 或 features_json）')
  }
  if (queries?.queries?.length) {
    lines.push(`- 检索式（${queries.queries.length} 组，规则 ${queries.rulesVersion}）：`)
    queries.queries.forEach((q) => lines.push(`  ${q.id} ${q.label}：${truncate(q.text, 140)}`))
    if (queries.heuristicClasses?.length) lines.push(`- 分类号提示：原文 ${queries.originalClasses?.join(' ') || '无'}；启发式 ${queries.heuristicClasses.join(' ')}（仅检索扩展，不代表审查结论）`)
  }
  lines.push('提示：可直接把 file_path/text/publication_number + cutoff_date（如缺失）+ features_json 交给 patent_review 做完整检索与报告。')
  return lines.join('\n')
}

export function formatSearchText(result) {
  const lines = []
  lines.push(`【专利检索】query="${truncate(result.query, 100)}"｜耗时 ${result.durationMs}ms｜外呼请求 ${result.outboundRequests ?? 0}`)
  lines.push(`- 源状态：${sourceLine(result.sourceStatus)}`)
  if (result.candidates?.length) {
    lines.push(`- 命中 ${result.candidates.length} 条（未做 cutoff 过滤/同族去重；由 patent_review 统一处理）：`)
    result.candidates.forEach((c, i) => {
      lines.push(`  ${i + 1}. ${c.publicationNumber || c.recordId}｜${truncate(c.title || '', 60)}｜${c.publicationDate || 'unknown'}｜${c.source}${c.snippet ? `｜${truncate(c.snippet, 80)}` : ''}`)
    })
  } else {
    lines.push('- 无命中。')
  }
  lines.push('')
  const sourceEntries = Object.values(result.sourceStatus || {})
  const statuses = sourceEntries.map((s) => s?.status || 'error')
  const failed = sourceEntries.filter((s) => s && !['ok', 'disabled', 'not_configured', 'not_available'].includes(s.status))
  const succeeded = sourceEntries.filter((s) => s?.status === 'ok')
  const aggregateStatus = failed.length === 0
    ? (succeeded.length > 0 ? 'ok' : (statuses[0] || 'error'))
    : (succeeded.length > 0 ? 'partial' : (failed.find((s) => s.status === 'error' || s.status === 'blocked')?.status || failed[0]?.status || 'error'))
  const aggregateNote = failed
    .map((s) => `${s.source || 'source'}:${s.status}${s.note ? `(${truncate(s.note, 160)})` : ''}`)
    .join('；')
  lines.push('---SEED_HITS_JSON---')
  lines.push(JSON.stringify({ source: Object.keys(result.sourceStatus || {}).join(','), status: aggregateStatus, note: aggregateNote, seed_hits: result.seeds || [] }))
  lines.push('---END_SEED_HITS_JSON---')
  lines.push('（子智能体回传协议：把上面 JSON 作为 seed_hits 交给主智能体；仅一源、不派孙、不下结论。检索结果未经人工复核。）')
  return lines.join('\n')
}

export function formatDetailText(result) {
  const d = result.detail || {}
  const sections = result.sections || ['summary']
  const lines = []
  lines.push(`【专利详情】${d.publicationNumber || result.publicationNumber}${d.title ? `《${truncate(d.title, 70)}》` : ''}｜${d.fetchStatus || 'ok'}${result.cached ? '（缓存）' : ''}｜抓取 ${d.fetchedAt || '—'}｜来源 ${d.url || '—'}`)
  if (d.error) lines.push(`- 错误/未核验：${d.error}`)
  if (sections.includes('summary')) {
    lines.push(`- 申请人：${d.applicant || '缺失'}｜公开日：${d.publicationDate || '缺失'}｜优先权日：${d.priorityDate || '缺失'}｜申请日：${d.applicationDate || '缺失'}｜IPC：${(d.ipc || []).join(' ') || '缺失'}`)
    lines.push(`- 权要：${d.claims?.length || 0} 项${d.claimsFound === false ? '（未解析到）' : ''}｜说明书：${(d.description || []).length} 段（${(d.descriptionText || '').length} 字符）｜状态：${d.status || 'unknown'}`)
    if (d.abstract) lines.push(`- 摘要：${truncate(d.abstract, 500)}`)
    lines.push(`- 同族 ${d.family?.length || 0}｜被引 ${d.citedBy?.length || 0}｜引用 ${d.cited?.length || 0}｜相似 ${d.similar?.length || 0}`)
  }
  if (sections.includes('claims')) {
    lines.push('', `## 权利要求（${d.claims?.length || 0} 项）`)
    for (const c of d.claims || []) lines.push(`${c.no}. ${c.independent ? '[独立] ' : '[从属] '}${truncate(c.text, 1200)}`)
    if (!(d.claims || []).length) lines.push('（未解析到权利要求）')
  }
  if (sections.includes('description')) {
    lines.push('', `## 说明书（${(d.description || []).length} 段，显示前 8 段）`)
    for (const p of (d.description || []).slice(0, 8)) lines.push(`${p.paraNo} ${truncate(p.text, 500)}`)
  }
  if (sections.includes('family') || sections.includes('citations') || sections.includes('legal')) {
    if (sections.includes('family')) lines.push('', `## 同族/also published：${(d.family || []).join('、') || '无'}`)
    if (sections.includes('citations')) lines.push(`## 被引（Cited By）：${(d.citedBy || []).join('、') || '无'}`, `## 引用（Citations）：${(d.cited || []).join('、') || '无'}`, `## 相似：${(d.similar || []).join('、') || '无'}`)
    if (sections.includes('legal')) {
      lines.push(`## 法律状态（Google 二次加工，需以 CNIPA 为准）：${d.legalEvents?.length ? '' : '未解析到'}`)
      for (const e of (d.legalEvents || []).slice(0, 12)) lines.push(`- ${truncate(e, 180)}`)
    }
  }
  lines.push('', '提示：详情来自 Google Patents 页面解析（非官方接口），可能缺项；同族/引证/法状以官方登记为准。')
  return lines.join('\n')
}

export function formatExpandText(result) {
  const label = { family: '同族', cited: '引用文献（后向）', citing: '被引（前向）', similar: '相似文献' }[result.via] || result.via
  const lines = [`【专利扩展】${result.publicationNumber} via=${result.via}（${label}）：${result.items?.length || 0} 条${result.cached ? '（缓存）' : ''}｜抓取 ${result.fetchedAt || '—'}｜${result.url || ''}`]
  if (result.items?.length) result.items.forEach((p, i) => lines.push(`${i + 1}. ${p}`))
  else lines.push('未解析到（页面结构可能变化，或该专利确无此类链接；不编造）。')
  lines.push('（Google Patents 页面解析结果，非官方 API；同族/引证以官方登记为准。）')
  return lines.join('\n')
}

export function formatCompareText(result) {
  const lines = []
  if (result.needsInput?.length) {
    lines.push(`【特征对照】${result.target?.publicationNumber || result.target?.file || '专利'}｜需要补充信息：`)
    for (const x of result.needsInput) lines.push(`- ${x}`)
    lines.push(`- ${result.note || '缺少 cutoff，未输出 X/Y 结论。'}`)
    lines.push(DISCLAIMER)
    return lines.join('\n')
  }
  lines.push(`【特征对照】${result.target?.publicationNumber || result.target?.file || '专利'}${result.target?.title ? `《${truncate(result.target.title, 60)}》` : ''}｜cutoff=${result.cutoff || '—'}｜本申请申请日=${result.dateContext?.applicationDate || '—'}（${result.dateContext?.applicationDateSource === 'application' ? '申请日' : 'cutoff 近似'}）｜特征 ${result.features.length} 项（${result.featuresSource}）｜耗时 ${result.durationMs}ms`)
  for (const row of result.rows) {
    const s = row.matrix?.summary
    const label = row.label || result.advice.candidateLabels[row.publicationNumber] || '—'
    lines.push('', `## ${row.publicationNumber}${row.title ? `《${truncate(row.title, 60)}》` : ''}｜${row.dateEligible === false ? `不参与 X/Y（${label}）` : row.matrix?.detailAvailable ? `命中 ${s.hits} 部分 ${s.partials} 未命中 ${s.misses} 未核验 ${s.unverified} / ${s.total}` : '未取到原文/未核验'}｜标签 ${label}`)
    if (row.fetchError) lines.push(`- 取详情失败：${row.fetchError}`)
    if (row.dateReason) lines.push(`- 日期校验：${row.dateReason}${row.dateNote ? `；${row.dateNote}` : ''}`)
    for (const f of row.matrix?.features || []) {
      const ev = f.evidence?.[0]
      const loc = ev?.claimNo ? `权${ev.claimNo}` : ev?.paraNo ? ev.paraNo : ev?.label || ''
      lines.push(`- ${f.featureId} [${f.status}${loc ? ' ' + loc : ''}]：${truncate(f.featureText, 70)}${ev ? `\n    「${truncate(String(ev.quote || '').replace(/\s+/g, ' '), 220)}」` : ''}`)
    }
  }
  lines.push('', `- 初步标签（草稿）：${result.advice.label === 'none' ? '证据不足/未形成 X/Y/A' : result.advice.label}。${result.advice.summary}`)
  lines.push(`- 说明：${result.note}`)
  lines.push(DISCLAIMER)
  return lines.join('\n')
}

export function formatReportText(result) {
  if (result.action === 'list') {
    const lines = [`【报告列表】${result.reportsDir}（共 ${result.total} 个，显示 ${result.entries.length} 个）`]
    for (const e of result.entries) lines.push(`- ${e.runId}｜${e.generatedAt}｜${e.target}｜${e.privacy}｜候选 ${e.candidates ?? '—'}｜标签 ${e.label || '—'}｜${e.dir}`)
    return lines.join('\n')
  }
  if (result.action === 'export') {
    return [`【报告导出】format=${result.format}｜源 ${result.reportDir}｜输出 ${result.outDir}`, ...result.exported.map((p) => `- ${p}`)].join('\n')
  }
  return [`【报告读取】${result.reportDir}｜run=${result.manifest?.runId}｜目标 ${result.manifest?.target?.publicationNumber || result.manifest?.target?.fileName || '—'}｜文件：${(result.files || []).join('、')}`, '', truncate(result.reportMd || '', 12000), '', `（完整报告：${result.reportDir}/report.md）`].join('\n')
}

export function formatConfigText(result) {
  const c = result.config || {}
  const lines = [`【专利审查配置】v${PLUGIN_VERSION}｜${result.ok ? '已读取（凭据只显示是否配置，不回显）' : '错误'}`]
  lines.push(`- 源开关：${Object.entries(result.sources || {}).map(([k, v]) => `${k}=${v.enabled ? '开' : '关'}${v.configured ? '' : '（未配置）'}`).join('；')}`)
  lines.push(`- 多子智能体并行：${c.multiAgent?.enabled ? `开（最多 ${c.multiAgent.maxAgents} 个，${c.multiAgent.mode}）` : '关'}｜检索深度：${c.searchDepth}｜隐私：${c.privacyMode}｜并发：${c.concurrency}｜超时：${c.timeoutMs}ms｜限速：${c.rateLimitMs}ms`)
  lines.push(`- 网络代理：${proxySummary(result)}`)
  lines.push(`- 候选上限：${c.maxCandidates}｜详情对照上限：${c.detailTopN}｜报告目录：${result.paths?.reportsDir || '—'}｜数据目录：${result.paths?.dataDir || '—'}`)
  lines.push(`- 凭据状态：EPO OPS=${result.credentials?.epoOps?.configured ? '已配置' : '未配置'}；USPTO=${result.credentials?.uspto?.configured ? '已配置' : '未配置'}；OpenAlex=${result.credentials?.openAlex?.hasKey ? '已配置可选 key' : '免 key（共享日额度）'}；代理凭据=${result.credentials?.proxy?.configured ? '已配置' : '未配置'}`)
  if (result.tested) lines.push(`- 连接测试：${truncate(Object.entries(result.tested).map(([k, v]) => `${k}=${v.status}${v.hits !== undefined ? `(${v.hits})` : ''}${v.requests ? `[req ${v.requests}]` : ''}${v.errorCode ? `{${v.errorCode}}` : ''}${v.via ? `[via ${v.via}${v.proxyHost ? ` ${v.proxyHost}` : ''}]` : ''}${v.note ? ` ${v.note}` : ''}${v.hint ? ` 提示：${v.hint}` : ''}`).join('；'), 1200)}`)
  if (result.proxyTest) {
    const p = result.proxyTest
    lines.push(`- 代理测试：${p.status}${p.httpStatus ? ` HTTP ${p.httpStatus}` : ''}${p.proxyHost ? ` via ${p.proxyHost}` : ''}${p.requests !== undefined ? ` [req ${p.requests}]` : ''}${p.errorCode ? ` {${p.errorCode}}` : ''}${p.durationMs !== undefined ? ` ${p.durationMs}ms` : ''}${p.hint ? ` 提示：${truncate(p.hint, 200)}` : ''}`)
  }
  return lines.join('\n')
}

export function formatStatusText(result) {
  const cfg = result.config || {}
  const lines = [`【专利审查插件状态】v${result.version}｜数据目录 ${result.paths?.dataDir}｜报告目录 ${result.paths?.reportsDir}`]
  lines.push(`- 源：${Object.entries(result.sources || {}).map(([k, v]) => `${k}=${v.enabled ? '开' : '关'}/${v.configured ? '已配置' : '未配置'}${result.sourceHealth?.[k] ? `（上次 ${result.sourceHealth[k].status} @ ${result.sourceHealth[k].at}）` : ''}`).join('；')}`)
  lines.push(`- 并行：${cfg.multiAgent?.enabled ? `开 max ${cfg.multiAgent.maxAgents} ${cfg.multiAgent.mode}` : '关'}｜深度 ${cfg.searchDepth}｜隐私 ${cfg.privacyMode}｜并发 ${cfg.concurrency}｜超时 ${cfg.timeoutMs}ms｜限速 ${cfg.rateLimitMs}ms`)
  lines.push(`- 网络代理：${proxySummary(result)}`)
  lines.push(`- 报告：${result.reportCount ?? 0} 个；最近：${(result.reports || []).slice(0, 5).map((r) => `${r.runId}(${r.target}, ${r.label || '—'})`).join('；') || '无'}`)
  lines.push(`- 凭据：EPO OPS=${result.credentials?.epoOps?.configured ? '已配置' : '未配置'}；USPTO=${result.credentials?.uspto?.configured ? '已配置' : '未配置'}；OpenAlex=${result.credentials?.openAlex?.hasKey ? '已配置' : '免 key'}`)
  if (result.lastRun) lines.push(`- 上次运行：${result.lastRun.runId} @ ${result.lastRun.at}｜${result.lastRun.target}｜${result.lastRun.privacy}｜候选 ${result.lastRun.candidates}｜标签 ${result.lastRun.label}`)
  return lines.join('\n')
}

export function formatProxyTestText(result) {
  const p = result || {}
  const lines = [`【代理测试】${p.status || 'unknown'}${p.httpStatus ? ` HTTP ${p.httpStatus}` : ''}｜via=${p.via || '—'}${p.proxyHost ? `（${p.proxyHost}）` : ''}｜请求 ${p.requests ?? 0} 次｜耗时 ${p.durationMs ?? 0}ms`]
  if (p.errorCode) lines.push(`- 错误码：${p.errorCode}`)
  if (p.hint) lines.push(`- 提示：${p.hint}`)
  if (p.note) lines.push(`- 说明：${p.note}`)
  return lines.join('\n')
}
