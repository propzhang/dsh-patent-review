/**
 * Review service: the single implementation shared by tools, the /patent
 * command and the settings bridge. Orchestrates parse → features → queries →
 * concurrent sources → filter/dedupe/rank → details → verbatim evidence →
 * X/Y/A draft advice → report files.
 */

import fs from 'node:fs'
import path from 'node:path'

import { createConfigStore, resolveDataDir, SOURCE_NAMES, SOURCE_LABELS } from './config.js'
import { parseCase, splitClaims, normalizePublicationNumber, splitBasePub, decidePrivacy as decidePrivacyImpl } from './parse.js'
import { splitFeatures, normalizeFeaturesOverride, buildQueries, queriesForSource, extractKeywords, FEATURE_RULES_VERSION } from './features.js'
import { createSources, ONLINE_SOURCES } from './sources/index.js'
import { createHttpTransport } from './proxy.js'
import { fetchText, networkCode, networkHint } from './http.js'
import { filterAndRank, evaluateCandidate, buildAdvice, normalizeCandidate, classifyCandidateDates, countryOfPublication, detailTierOf } from './evidence.js'
import { renderReport, candidatesCsv, matrixCsv } from './report.js'
import { formatReviewSummary, formatSearchText, formatDetailText, formatExpandText, formatParseText, formatCompareText, formatReportText, formatConfigText, formatStatusText } from './format.js'
import {
  DISCLAIMER,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  PrivacyViolationError,
  RULES_VERSION,
  UserError,
  clampInt,
  ensureDir,
  errorMessage,
  mapLimit,
  nowIso,
  randomId,
  redactSecrets,
  safeSegment,
  sha256Hex,
  shortHash,
  todayIso,
  truncate,
  uniq,
  writeJson,
  writeText,
} from './util.js'

const FILES = ['report.md', 'candidates.json', 'matrix.json', 'queries.json', 'advice_draft.json', 'candidates.csv', 'matrix.csv']

/** True when the request or configuration demands strict local-only behavior. */
function strictRequested(req, cfg) {
  return req?.offline === true || req?.privacy === 'strict' || cfg?.privacyMode === 'strict'
}

/** Containment check for report directories (blocks `..` traversal and sibling prefixes). */
function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
}

function uniqueDir(base, name) {
  ensureDir(base)
  let candidate = path.join(base, name)
  let i = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(base, `${name}-${i++}`)
  }
  ensureDir(candidate)
  return candidate
}

function sha256File(file) {
  try {
    const buf = fs.readFileSync(file)
    return { sha256: sha256Hex(buf), bytes: buf.length }
  } catch {
    return undefined
  }
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`操作超时（${ms}ms）`)
      e.code = 'TIMEOUT'
      reject(e)
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export function normalizeSeedHits(input) {
  if (input === undefined || input === null || input === '') return []
  let value = input
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input)
    } catch (error) {
      throw new UserError(`seed_hits 不是合法 JSON：${error.message}`)
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.seed_hits)) value = value.seed_hits
  if (!Array.isArray(value)) throw new UserError('seed_hits 必须是数组，或 {seed_hits:[...]}')
  const out = []
  for (const raw of value.slice(0, 200)) {
    if (!raw || typeof raw !== 'object') continue
    const item = { ...raw }
    if (!item.source) item.source = 'seed'
    if (item.seed === undefined) item.seed = true
    out.push(item)
  }
  return out
}

function seedDetailOf(seed) {
  if (!seed || typeof seed !== 'object') return null
  if (seed.detail && typeof seed.detail === 'object' && (seed.detail.claims || seed.detail.fullText || seed.detail.descriptionText)) {
    return { ...seed.detail, publicationNumber: seed.detail.publicationNumber || seed.publicationNumber, fetchStatus: 'ok', source: seed.detail.source || 'seed' }
  }
  const hasClaims = seed.claims || seed.claimsText
  const descRaw = seed.description || seed.descriptionText || seed.fullText
  if (!hasClaims && !descRaw && !seed.abstract) return null
  let claims = []
  if (Array.isArray(seed.claims)) {
    claims = seed.claims
      .map((c, i) => (typeof c === 'string' ? { no: i + 1, text: c, independent: true } : { no: c.no ?? c.num ?? i + 1, text: String(c.text || ''), independent: c.independent }))
      .filter((c) => c.text.trim().length >= 3)
  } else if (typeof seed.claims === 'string' || seed.claimsText) {
    claims = splitClaims(typeof seed.claims === 'string' ? seed.claims : seed.claimsText)
  }
  const descText = typeof descRaw === 'string' ? descRaw : descRaw?.text || ''
  const fullText = [seed.abstract || '', ...claims.map((c) => c.text), descText].filter(Boolean).join('\n')
  if (!fullText.trim()) return null
  return {
    publicationNumber: seed.publicationNumber,
    title: seed.title,
    abstract: seed.abstract,
    claims,
    descriptionText: descText,
    fullText,
    fetchedAt: seed.fetchedAt || undefined,
    origin: 'seed',
    fetchedAtProvided: Boolean(seed.fetchedAt),
    fetchStatus: 'ok',
    source: 'seed',
  }
}

export function createService({ ctx, dataDir, rawConfig = {}, fetchImpl, endpoints, pythonPath, log = () => {}, transportOptions = {} }) {
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : resolveDataDir(rawConfig)
  const store = createConfigStore({ dataDir: resolvedDataDir, log })
  let cachedSources = null
  let cachedSig = ''
  let cachedTransport = null
  let transportSig = ''
  let injectedTransport = null
  let injectedSig = ''

  function getConfig() {
    return store.getConfig()
  }

  /** Proxy transport is created lazily from config; no env/registry probe happens here. */
  function getTransport(cfg = getConfig()) {
    if (fetchImpl) {
      const sig = JSON.stringify(cfg.proxy || {})
      if (!injectedTransport || injectedSig !== sig) {
        injectedTransport = createHttpTransport({ config: cfg, fetchImpl, log })
        injectedSig = sig
      }
      return injectedTransport
    }
    const sig = JSON.stringify(cfg.proxy || {})
    if (!cachedTransport || sig !== transportSig) {
      const old = cachedTransport
      cachedTransport = createHttpTransport({
        config: cfg,
        getCredentials: () => store.getCredentials(),
        log,
        ...transportOptions,
      })
      transportSig = sig
      if (old) {
        try {
          Promise.resolve(old.close?.()).catch(() => {})
        } catch {}
      }
    }
    return cachedTransport
  }

  /** Attach the (sanitized) last-known transport route without probing env/registry. */
  function withProxyState(pub) {
    let tr = cachedTransport || injectedTransport
    try {
      // Creating/rebuilding the transport is pure (no env/reg probe, no ProxyAgent);
      // a config change rebuilds it and closes the previous agent.
      tr = getTransport(getConfig())
    } catch {
      tr = cachedTransport || injectedTransport
    }
    let resolved = null
    if (tr) {
      try {
        resolved = tr.describe()
      } catch {
        resolved = null
      }
    }
    return { ...pub, proxy: { ...(pub.proxy || {}), resolved } }
  }

  async function dispose() {
    const list = [cachedTransport, injectedTransport].filter(Boolean)
    cachedTransport = null
    transportSig = ''
    injectedTransport = null
    injectedSig = ''
    cachedSources = null
    cachedSig = ''
    for (const tr of list) {
      try {
        await tr.close?.()
      } catch {}
    }
  }

  function getSources() {
    const cfg = getConfig()
    const sig = JSON.stringify({ ...cfg, pythonPath: cfg.pythonPath || pythonPath || '' })
    if (!cachedSources || sig !== cachedSig) {
      const transport = getTransport(cfg)
      cachedSources = createSources({
        ctx,
        config: cfg,
        dataDir: resolvedDataDir,
        fetchImpl: transport.fetch,
        endpoints,
        log,
        getCredentials: () => store.getCredentials(),
      })
      cachedSig = sig
    }
    return { cfg, src: cachedSources }
  }

  function sourceConfigured(name) {
    const creds = store.getCredentials()
    if (name === 'epoOps') return creds.epoOps.configured
    if (name === 'uspto') return creds.uspto.configured
    if (name === 'localCn') return false
    return true
  }

  function pythonOf(cfg) {
    return cfg.pythonPath || pythonPath || ''
  }

  async function prepare({ file_path, text, publication_number, cutoff_date, features_json, privacy = 'auto', allow_online = false, offline = false } = {}) {
    const cfg = getConfig()
    const parsed = await parseCase({ file_path, text, publication_number, cutoff_date, pythonPath: pythonOf(cfg) })
    const requested = privacy || 'auto'
    const decision = decidePrivacySafe(parsed, { requested, configMode: cfg.privacyMode, offline, allowOnline: allow_online === true })
    const cutoff = parsed.cutoff
    const override = normalizeFeaturesOverride(features_json, { rawText: parsed.claimsText || parsed.abstract || '' })
    let features = override
    let featuresSource = override ? 'override(features_json)' : 'rule'
    if (!features) {
      const primary = (parsed.independentClaims || [])[0] || (parsed.claims || [])[0]
      if (primary) features = splitFeatures(primary.text)
      else features = []
    }
    const queriesBundle = features.length ? buildQueries(features, { ...parsed, claimsText: parsed.claimsText }) : { queries: [], coreKeywords: [], coreKeywordsEn: [], classes: [], originalClasses: [], heuristicClasses: [], primaryClass: '', generatedAt: nowIso(), rulesVersion: FEATURE_RULES_VERSION, note: '' }
    return { cfg, parsed, requested, decision, cutoff, features, featuresSource, queriesBundle, override }
  }

  // ───────────────────────────── review ─────────────────────────────

  async function review(req = {}) {
    const t0 = Date.now()
    const timings = {}
    const warnings = []
    const runId = `run-${stamp()}-${randomId(6)}`
    const created = nowIso()
    const cfg0 = getConfig()
    const requested = req.privacy || 'auto'
    let offline = req.offline === true
    let parsed = await parseCase({ file_path: req.file_path, text: req.text, publication_number: req.publication_number, cutoff_date: req.cutoff_date, pythonPath: pythonOf(cfg0) })
    let decision = decidePrivacySafe(parsed, { requested, configMode: cfg0.privacyMode, offline, allowOnline: req.allow_online === true })
    let targetDetail = null
    const targetDetailNotes = []

    const sourceList = normalizeSourceList(req.sources, cfg0.sources)
    const googleAllowed = cfg0.sources.googlePatents && sourceList.includes('googlePatents')

    const CUTOFF_MSG = 'cutoff：缺少申请日与优先权日，无法计算检索截止日。请提供申请日/优先权日，或显式传 cutoff_date（YYYY-MM-DD）；插件不会默认使用今天。'
    const FEATURES_MSG = 'features：未拆出技术特征（缺少独立权利要求或 features_json）。请提供含权利要求的文本/Word/XML，或传 features_json。'
    const computeFeatures = () => {
      const ov = normalizeFeaturesOverride(req.features_json, { rawText: parsed.claimsText || parsed.abstract || '' })
      if (ov) return { features: ov, featuresSource: 'override(features_json)', override: ov }
      const primary = (parsed.independentClaims || [])[0] || (parsed.claims || [])[0]
      return { features: primary ? splitFeatures(primary.text) : [], featuresSource: 'rule', override: null }
    }
    const needsInputResult = (needsInput) => {
      const blocked = {
        ok: true,
        needsInput,
        needsInputMessage: `需要补充信息后再检索：\n- ${needsInput.join('\n- ')}`,
        runId,
        reportDir: null,
        parsed,
        cutoff: parsed.cutoff,
        privacy: { ...decision, outboundRequests: 0, allowOnline: req.allow_online === true, audit: [] },
        timings: { totalMs: Date.now() - t0 },
        warnings,
      }
      blocked.summaryText = formatReviewSummary(blocked)
      return blocked
    }

    let cutoff = parsed.cutoff
    let { features, featuresSource, override } = computeFeatures()
    timings.parseMs = 0
    timings.featuresMs = 0

    // Pre-check BEFORE any outbound request: without a cutoff we cannot filter
    // prior art; ask the user and make zero requests (no target detail fetch).
    if (cutoff.missing) {
      const needsInput = [CUTOFF_MSG]
      if (!features.length) needsInput.push(FEATURES_MSG)
      return needsInputResult(needsInput)
    }

    // Publication-number-only input: fetch the target detail (standard mode only) to obtain claims/title.
    if (parsed.source?.kind === 'publication_number' && !(parsed.claims || []).length && !features.length) {
      if (decision.mode === 'standard' && googleAllowed) {
        try {
          const { src } = getSources()
          const r = await src.googlePatents.get(parsed.publicationNumber, { offline, refresh: req.refresh === true })
          targetDetail = r.detail
          mergeTargetDetail(parsed, r.detail)
          targetDetailNotes.push('目标公开号详情来自 Google Patents（用于取得权要/标题）')
          if (r.attempts?.length) warnings.push(`取得目标公开号详情时发起了 ${r.attempts.length} 次外部请求`)
        } catch (error) {
          targetDetailNotes.push(`目标公开号详情获取失败：${redactSecrets(errorMessage(error))}`)
          warnings.push(`无法从 Google Patents 取得 ${parsed.publicationNumber} 的权要：${redactSecrets(errorMessage(error))}`)
        }
      } else if (decision.mode === 'strict') {
        targetDetailNotes.push('strict/离线：未抓取目标公开号原文')
      } else {
        targetDetailNotes.push('googlePatents 已在设置中关闭：未抓取目标公开号原文')
      }
      // Re-evaluate privacy now that detail may have added publicationDate.
      decision = decidePrivacySafe(parsed, { requested, configMode: cfg0.privacyMode, offline, allowOnline: req.allow_online === true })
      cutoff = parsed.cutoff
      ;({ features, featuresSource, override } = computeFeatures())
    }

    // Surface feature-splitting truncation/length warnings (never drop steps silently).
    const featureWarnings = Array.isArray(features?.warnings) ? [...features.warnings] : []
    for (const w of featureWarnings) warnings.push(w)
    const featuresTruncated = Boolean(features?.truncated)
    const featuresDropped = Number(features?.dropped) || 0

    const queriesBundle = features.length
      ? buildQueries(features, { ...parsed, claimsText: parsed.claimsText })
      : { queries: [], coreKeywords: [], coreKeywordsEn: [], classes: [], originalClasses: [], heuristicClasses: [], primaryClass: '', generatedAt: nowIso(), rulesVersion: FEATURE_RULES_VERSION, note: '' }

    const needsInput = []
    if (cutoff.missing) needsInput.push(CUTOFF_MSG)
    if (!features.length) needsInput.push(FEATURES_MSG)
    if (needsInput.length) return needsInputResult(needsInput)
    if (queriesBundle.queries.length < 4) warnings.push(`生成的检索式仅 ${queriesBundle.queries.length} 组（少于 4 组），请检查特征关键词`)

    const cfg = getConfig()
    const { src } = getSources()
    const depth = cfg.searchDepth
    const seedHits = normalizeSeedHits(req.seed_hits)
    const seedDetails = new Map()
    const seedByBase = new Map()
    for (const s of seedHits) {
      const d = seedDetailOf(s)
      if (!d) continue
      seedDetails.set(s.publicationNumber || s.recordId, d)
      if (s.publicationNumber) {
        const norm = normalizePublicationNumber(s.publicationNumber)
        if (norm) {
          seedDetails.set(norm, d)
          seedByBase.set(splitBasePub(norm).base, d)
        }
      }
    }
    const seedFor = (cand) => {
      const key = cand.publicationNumber || cand.recordId
      if (seedDetails.has(key)) return seedDetails.get(key)
      if (cand.publicationNumber) {
        const norm = normalizePublicationNumber(cand.publicationNumber)
        if (norm && seedDetails.has(norm)) return seedDetails.get(norm)
        return seedByBase.get(splitBasePub(norm || cand.publicationNumber).base) || null
      }
      return null
    }
    const outboundAudit = []
    const executed = []
    const sourceStatus = {}
    const allItems = []
    const detailAuditMap = new Map()

    // Search target: if the target came from a publication number, exclude it from prior-art candidates by pub base.
    const targetBase = parsed.publicationNumber ? splitBasePub(parsed.publicationNumber).base : ''

    const tSearch = Date.now()
    const sourcesToRun = SOURCE_NAMES.filter((name) => (name === 'localCn' ? true : true))

    const runSource = async (name) => {
      const started = Date.now()
      const enabled = cfg.sources[name] && sourceList.includes(name)
      const configured = name === 'localCn' ? false : name === 'webSearch' ? true : sourceConfigured(name)
      const entry = { source: name, enabled, configured, status: 'disabled', hits: 0, requests: 0, durationMs: 0, cached: false, note: '', queries: [] }
      if (!enabled) {
        entry.note = !cfg.sources[name] ? '设置中已关闭（不发 HTTP）' : '本次请求未选择该源（不发 HTTP）'
        return { entry, items: [], audit: [] }
      }
      if (name === 'localCn') {
        entry.status = 'not_available'
        entry.note = '占位：本地 CN 全量库未接入（待 ipdps 数据）'
        return { entry, items: [], audit: [] }
      }
      if (decision.mode === 'strict' && name === 'webSearch') {
        entry.status = 'disabled'
        entry.note = 'strict/离线：禁止外部 web 搜索（不发 HTTP）'
        return { entry, items: [], audit: [] }
      }
      if ((name === 'epoOps' && !configured) || (name === 'uspto' && !configured)) {
        entry.status = 'not_configured'
        entry.note = `${SOURCE_LABELS[name]} 未配置凭据（epoOps 需 EPO_OPS_KEY/SECRET；uspto 需 USPTO_API_KEY）`
        return { entry, items: [], audit: [] }
      }
      if (name === 'webSearch') {
        const web = typeof ctx?.get === 'function' ? ctx.get('web') : undefined
        if (!web || typeof web.search !== 'function') {
          entry.status = 'not_configured'
          entry.note = '当前 profile 未提供可用的 web.search；可由主智能体先调用 web_search 并把结果作为 seed_hits 传入'
          return { entry, items: [], audit: [] }
        }
      }
      const pickedQueries = queriesForSource(name, queriesBundle.queries, depth)
      if (!pickedQueries.length) {
        entry.status = 'no_results'
        entry.note = '没有分配给该源的检索式'
        return { entry, items: [], audit: [] }
      }
      const items = []
      const audit = []
      let requests = 0
      let anyOk = false
      let lastError = ''
      let timedOut = false
      let notConfigured = ''
      let providerBlocked = ''
      let skippedReason = 'skipped after not_configured'
      const offlineMode = decision.mode === 'strict' || offline
      for (const q of pickedQueries) {
        const qStart = Date.now()
        const qStat = { queryId: q.id, kind: q.kind, status: 'ok', hits: 0, tries: 0, durationMs: 0, cached: false, note: '' }
        try {
          let r
          const signal = undefined
          if (name === 'googlePatents') {
            r = await src.googlePatents.search(q.googleQ, { language: q.language, num: 10, offline: offlineMode, refresh: req.refresh === true, signal })
          } else if (name === 'openAlex') {
            r = await src.openAlex.search(q.openAlexQuery, { num: cfg.openAlexPerPage, offline: offlineMode, refresh: req.refresh === true, signal })
          } else if (name === 'epoOps') {
            r = await src.epoOps.search(q.epoQuery, { num: 10, offline: offlineMode, refresh: req.refresh === true, signal })
          } else if (name === 'uspto') {
            r = await src.uspto.search(q.googleQ, { num: 10, offline: offlineMode, refresh: req.refresh === true, signal })
          } else if (name === 'webSearch') {
            r = await src.webSearch.search(q.webQuery, { maxResults: 8, offline: offlineMode, signal })
          } else {
            r = { items: [], total: 0 }
          }
          if (r.offlineMiss) {
            qStat.status = 'no_results'
            qStat.note = offlineMode ? 'strict/离线：缓存未命中（未外呼）' : '离线/缓存未命中（未外呼）'
          }
          const rItems = (r.items || []).map((it) => ({ ...it, source: it.source || name, queryId: q.id }))
          items.push(...rItems)
          qStat.hits = rItems.length
          qStat.cached = Boolean(r.cached)
          qStat.tries = (r.attempts || []).length
          requests += qStat.tries
          for (const a of r.attempts || []) audit.push({ ...a, source: name, queryId: q.id, url: a.url || r.url })
          if (r.cached) entry.cached = true
          anyOk = true
        } catch (error) {
          const code = error?.code || ''
          const msg = redactSecrets(errorMessage(error))
          // Failed attempts were real outbound requests: count and audit them.
          const errAttempts = Array.isArray(error?.attempts) ? error.attempts : []
          qStat.tries = errAttempts.length
          requests += errAttempts.length
          for (const a of errAttempts) audit.push({ ...a, source: name, queryId: q.id, url: a.url || error?.url })
          if (error?.status) qStat.httpStatus = error.status
          if (error?.antiBot) qStat.antiBot = true
          const isBlocked = code === 'PROVIDER_BLOCKED' || code === 'HTTP_503_ANTIBOT' || Boolean(error?.blocked)
          const hint = error?.hint ? redactSecrets(String(error.hint)) : ''
          qStat.status = isBlocked ? 'blocked' : code === 'TIMEOUT' ? 'timeout' : code === 'NOT_CONFIGURED' ? 'not_configured' : 'error'
          qStat.errorCode = error?.errorCode || ''
          qStat.note = [msg, error?.note, hint].filter(Boolean).join('；').slice(0, 400)
          if (code === 'NOT_CONFIGURED') {
            notConfigured = msg
            skippedReason = 'skipped after not_configured'
            qStat.durationMs = Date.now() - qStart
            entry.queries.push(qStat)
            executed.push({ source: name, queryId: q.id, status: qStat.status, hits: qStat.hits, tries: qStat.tries, durationMs: qStat.durationMs, cached: qStat.cached, note: qStat.note })
            break
          }
          if (isBlocked) {
            providerBlocked = qStat.note
            lastError = msg
            skippedReason = `skipped after circuit breaker: ${msg}`.slice(0, 220)
            qStat.durationMs = Date.now() - qStart
            entry.queries.push(qStat)
            executed.push({ source: name, queryId: q.id, status: qStat.status, hits: qStat.hits, tries: qStat.tries, durationMs: qStat.durationMs, cached: qStat.cached, note: qStat.note })
            break
          }
          if (code === 'TIMEOUT') timedOut = true
          lastError = [msg, hint].filter(Boolean).join('；')
        }
        qStat.durationMs = Date.now() - qStart
        entry.queries.push(qStat)
        executed.push({ source: name, queryId: q.id, status: qStat.status, hits: qStat.hits, tries: qStat.tries, durationMs: qStat.durationMs, cached: qStat.cached, note: qStat.note })
      }
      // record executed for every picked query even if loop broke early
      for (const q of pickedQueries) {
        if (!executed.some((e) => e.source === name && e.queryId === q.id)) executed.push({ source: name, queryId: q.id, status: 'skipped', hits: 0, tries: 0, durationMs: 0, cached: false, note: skippedReason })
      }
      entry.requests = requests
      entry.hits = items.length
      entry.durationMs = Date.now() - started
      if (providerBlocked) {
        entry.status = 'blocked'
        entry.note = providerBlocked.slice(0, 300)
      } else if (notConfigured) {
        entry.status = 'not_configured'
        entry.note = notConfigured.slice(0, 240)
      } else if (items.length > 0) {
        entry.status = 'ok'
        if (entry.cached) entry.note = offlineMode ? 'strict/离线：来自本地缓存（未外呼）' : '含缓存命中'
      } else if (anyOk) {
        entry.status = 'no_results'
        entry.note = offlineMode ? 'strict/离线：仅本地缓存查询，无命中（未外呼）' : '查询成功但无命中'
      } else if (timedOut) {
        entry.status = 'timeout'
        entry.note = (lastError || '请求超时').slice(0, 240)
      } else {
        entry.status = 'error'
        entry.note = (lastError || '所有查询失败').slice(0, 240)
      }
      return { entry, items, audit }
    }

    const budgetMs = Math.max(15000, cfg.timeoutMs * 4 + 8000)
    // Source fan-out honors cfg.concurrency (1..8).
    const results = await mapLimit(sourcesToRun, Math.max(1, Number(cfg.concurrency) || 1), async (name) => {
      try {
        return await withTimeout(runSource(name), budgetMs)
      } catch (error) {
        const timedOut = error?.code === 'TIMEOUT'
        const errAttempts = Array.isArray(error?.attempts) ? error.attempts : []
        return {
          entry: { source: name, enabled: Boolean(cfg.sources[name] && sourceList.includes(name)), configured: name === 'localCn' ? false : true, status: timedOut ? 'timeout' : 'error', hits: 0, requests: errAttempts.length, durationMs: budgetMs, cached: false, note: redactSecrets(errorMessage(error)).slice(0, 240), queries: [] },
          items: [],
          audit: errAttempts.map((a) => ({ ...a, source: name, url: a.url || error?.url })),
        }
      }
    })
    for (const r of results) {
      sourceStatus[r.entry.source] = r.entry
      allItems.push(...r.items)
      outboundAudit.push(...r.audit)
    }
    timings.searchMs = Date.now() - tSearch

    // Merge seeds + source items, exclude the target itself.
    const seedNormalized = seedHits
      .map((s) => ({ ...s, source: s.source || 'seed', seed: true }))
      .filter((s) => {
        if (!targetBase) return true
        const pub = normalizePublicationNumber(s.publicationNumber || '')
        return !(pub && splitBasePub(pub).base === targetBase)
      })
    const mergedRaw = [...seedNormalized, ...allItems].filter((s) => {
      if (!targetBase) return true
      const pub = normalizePublicationNumber(s.publicationNumber || '')
      return !(pub && splitBasePub(pub).base === targetBase)
    })
    const filtered = filterAndRank({
      candidates: mergedRaw,
      cutoff: cutoff.date,
      applicationDate: parsed.applicationDate || cutoff.date,
      country: countryOfTarget(parsed),
      features,
      coreKeywords: queriesBundle.coreKeywords,
      primaryClass: queriesBundle.primaryClass,
    })
    const maxCandidates = clampInt(req.max_candidates, 5, 100, cfg.maxCandidates)
    const top = filtered.eligible.slice(0, maxCandidates)
    const detailTopN = clampInt(req.detail_top_n, 0, 10, Math.min(10, cfg.detailTopN))

    // Detail selection: zero-outbound seed-fulltext (tier0) first, then fetchable
    // Google candidates (tier1); unfetchable tier2 never consumes a slot. On
    // failed fetches, keep trying later candidates up to 2x the budget and stop
    // immediately once the Google source breaker has tripped.
    // googlePatents in offline/strict mode can still reuse local cache; the
    // adapter receives offline:true, so this stays zero-outbound.
    const gpDetailAvailable = Boolean(cfg.sources.googlePatents && sourceList.includes('googlePatents'))
    const tieredCandidates = top
      .map((cand, idx) => ({ cand, idx, tier: detailTierOf(cand, { googlePatentsEnabled: gpDetailAvailable, seedDetail: seedFor(cand) }) }))
    const detailQueue = tieredCandidates
      .filter((x) => x.tier <= 1)
      .sort((a, b) => a.tier - b.tier || ((b.cand.score ?? -1) - (a.cand.score ?? -1)) || (a.idx - b.idx))
    // Unfetchable candidates (NPL/no-number/source-off) never displace a
    // fetchable candidate, but may fill genuinely leftover slots as unverified.
    const fallbackQueue = tieredCandidates
      .filter((x) => x.tier === 2)
      .sort((a, b) => ((b.cand.score ?? -1) - (a.cand.score ?? -1)) || (a.idx - b.idx))
    const detailTargets = []
    const tDetail = Date.now()
    const detailMap = new Map()
    const detailAudit = []
    let detailRequests = 0
    let detailSuccess = 0
    let detailAttempts = 0
    const maxDetailAttempts = detailTopN > 0 ? detailTopN * 2 : 0
    for (const item of detailQueue) {
      if (detailTopN <= 0 || detailSuccess >= detailTopN || detailAttempts >= maxDetailAttempts) break
      const cand = item.cand
      const key = cand.publicationNumber || cand.recordId
      const seedDetail = seedFor(cand)
      if (seedDetail) {
        detailTargets.push(cand)
        detailMap.set(key, { detail: seedDetail, url: cand.url, fetchedAt: seedDetail.fetchedAt, fromSeed: true })
        detailSuccess++
        continue
      }
      // tier1 guarantees a publication number and an enabled googlePatents source.
      const pub = cand.publicationNumber
      detailAttempts++
      detailTargets.push(cand)
      try {
        const r = await src.googlePatents.get(pub, { offline: decision.mode === 'strict' || offline, refresh: req.refresh === true })
        detailMap.set(key, { detail: r.detail, url: r.detail.url || cand.url, fetchedAt: r.detail.fetchedAt })
        for (const a of r.attempts || []) {
          detailAudit.push({ ...a, source: 'googlePatents', queryId: 'detail:' + pub })
          outboundAudit.push({ ...a, source: 'googlePatents', queryId: 'detail:' + pub })
        }
        detailRequests += (r.attempts || []).length
        detailSuccess++
      } catch (error) {
        const errAttempts = Array.isArray(error?.attempts) ? error.attempts : []
        for (const a of errAttempts) {
          detailAudit.push({ ...a, source: 'googlePatents', queryId: 'detail:' + pub, url: a.url || error?.url })
          outboundAudit.push({ ...a, source: 'googlePatents', queryId: 'detail:' + pub, url: a.url || error?.url })
        }
        detailRequests += errAttempts.length
        detailMap.set(key, { detail: { fetchStatus: 'fetch_error', error: redactSecrets(errorMessage(error)).slice(0, 240), publicationNumber: pub, url: cand.url, source: 'googlePatents' }, url: cand.url, fetchedAt: nowIso() })
        const code = error?.code || ''
        if (error?.blocked || code === 'PROVIDER_BLOCKED' || code === 'HTTP_503_ANTIBOT') break
      }
    }
    for (const item of fallbackQueue) {
      if (detailTopN <= 0 || detailTargets.length >= detailTopN) break
      const cand = item.cand
      const key = cand.publicationNumber || cand.recordId
      detailTargets.push(cand)
      const reason = (!cand.publicationNumber || cand.isNpl || /^(NPL|WEB):/.test(key))
        ? '非专利文献/无公开号：未抓取全文（可由子智能体在 seed_hits 中附带 claims/fullText）'
        : (!cfg.sources.googlePatents || !sourceList.includes('googlePatents'))
          ? 'googlePatents 源已在设置中关闭或未选择：未抓取详情（尊重源开关，不发请求）'
          : '当前离线/不可抓取：未抓取全文（未核验，不表示不存在）'
      detailMap.set(key, { detail: { fetchStatus: 'fetch_error', error: reason, publicationNumber: cand.publicationNumber || undefined, url: cand.url, source: 'none' }, url: cand.url, fetchedAt: nowIso() })
    }
    timings.detailMs = Date.now() - tDetail

    // Evidence phase
    const tEv = Date.now()
    const matrix = detailTargets.map((cand) => {
      const key = cand.publicationNumber || cand.recordId
      const d = detailMap.get(key)
      const ev = evaluateCandidate({ candidate: cand, detail: d?.detail, features, url: d?.url || cand.url, fetchedAt: d?.fetchedAt })
      return { ...ev, fetchError: d?.detail?.fetchStatus === 'fetch_error' ? d.detail.error : undefined, reason: d?.detail?.fetchStatus === 'fetch_error' ? d.detail.error : undefined }
    })
    const advice = buildAdvice({ features, matrix })
    const matrixByPub = new Map(matrix.map((m) => [m.publicationNumber || m.recordId, m]))
    const analyzedClaimNo = ((parsed.independentClaims || [])[0] || parsed.claims?.[0])?.no || 1
    const topWithScores = top.map((c) => {
      const id = c.publicationNumber || c.recordId
      const m = matrixByPub.get(id)
      const clueKeywords = uniq((m?.features || []).flatMap((f) => f.matchedKeywords || [])).slice(0, 12)
      return {
        ...c,
        hits: m?.summary.hits,
        partials: m?.summary.partials,
        keywordPartials: m?.summary.keywordPartials,
        verbatimCoverage: m?.summary.verbatimCoverage ?? m?.summary.hitCoverage,
        keywordCoverageAvg: m?.summary.keywordCoverageAvg,
        coverage: m?.summary.coverage,
        detailAvailable: m?.detailAvailable ?? false,
        detailOrigin: m?.detailOrigin ?? m?.origin,
        fetchReason: m?.fetchReason ?? m?.fetchError ?? m?.reason,
        independentClaimNo: analyzedClaimNo,
        detailed: Boolean(m),
        adviceLabel: advice.candidateLabels[id] || (m ? '—' : '未核验'),
        scoreBreakdown: c.breakdown,
        matchedKeywords: clueKeywords.length ? clueKeywords : c.matchedKeywords,
      }
    })
    // Deterministic final ordering: evidence-backed X/Y candidates first, then A, unverified last; ties by score.
    const labelRank = (label) => ({ X: 0, Y: 1, 'A（补缺）': 2, A: 3, '—': 4, '未核验': 5 }[label] ?? 4)
    const pubKey = (c) => String(c.publicationNumber || c.recordId || '')
    topWithScores.sort((a, b) => {
      const la = labelRank(advice.candidateLabels[pubKey(a)] || (a.detailed ? '—' : '未核验'))
      const lb = labelRank(advice.candidateLabels[pubKey(b)] || (b.detailed ? '—' : '未核验'))
      if (la !== lb) return la - lb
      if ((b.score ?? -1) !== (a.score ?? -1)) return (b.score ?? -1) - (a.score ?? -1)
      return pubKey(a).localeCompare(pubKey(b))
    })
    matrix.sort((a, b) => {
      const la = labelRank(advice.candidateLabels[a.publicationNumber || a.recordId] || '—')
      const lb = labelRank(advice.candidateLabels[b.publicationNumber || b.recordId] || '—')
      if (la !== lb) return la - lb
      return String(a.publicationNumber || a.recordId || '').localeCompare(String(b.publicationNumber || b.recordId || ''))
    })
    const conflictWithLabels = filtered.conflictApplications.map((c) => ({ ...c, adviceLabel: '抵触申请（单列）' }))
    const conflictUnknownWithLabels = (filtered.conflictUnknown || []).map((c) => ({ ...c, adviceLabel: '抵触申请待确认（缺申请日）' }))
    const undatedWithLabels = filtered.undated.map((c) => ({ ...c, adviceLabel: '公开日unknown' }))
    const dateContext = filtered.dateContext
    timings.evidenceMs = Date.now() - tEv

    // Detail requests roll into the source status + audit, and health is recorded.
    if (sourceStatus.googlePatents) {
      sourceStatus.googlePatents.requests = (sourceStatus.googlePatents.requests || 0) + detailRequests
      sourceStatus.googlePatents.detailRequests = detailRequests
    }
    for (const name of Object.keys(sourceStatus)) {
      sourceStatus[name].lastCheck = sourceStatus[name].status
    }
    store.recordSourceHealth(sourceStatus)
    const outboundRequests = outboundAudit.length
    const privacy = {
      mode: decision.mode,
      localOnly: decision.localOnly,
      reasons: decision.reasons,
      publicationStatus: decision.publicationStatus,
      outboundRequests,
      allowOnline: req.allow_online === true,
      audit: dedupeAudit(outboundAudit),
    }
    if (decision.mode === 'strict' && outboundRequests !== 0) {
      warnings.push(`隐私自检异常：strict 模式记录了 ${outboundRequests} 次外呼（应为 0）`)
    }

    // Report files
    const tReport = Date.now()
    const generatedAt = nowIso()
    const caseName = safeSegment(parsed.publicationNumber || parsed.applicationNumber || 'case')
    let reportDir
    if (req.out_dir) {
      // Never overwrite existing non-empty directory content: use a fresh
      // unique subdirectory and return that actual path.
      const base = path.resolve(String(req.out_dir))
      let nonEmpty = false
      try {
        nonEmpty = fs.existsSync(base) && fs.readdirSync(base).length > 0
      } catch {}
      reportDir = nonEmpty ? uniqueDir(base, `run-${stamp()}-${shortHash(runId, 4)}`) : (ensureDir(base), base)
    } else {
      reportDir = uniqueDir(store.resolveReportsDir(cfg), `${caseName}-${stamp()}-${shortHash(runId, 4)}`)
    }
    const independentClaims = parsed.independentClaims || []
    const primaryClaim = independentClaims[0] || parsed.claims?.[0] || null
    const independentClaimInfos = independentClaims.map((c) => ({ no: c.no, analyzed: c.no === analyzedClaimNo }))
    const unanalyzedIndependentClaims = independentClaims.filter((c) => c.no !== analyzedClaimNo).map((c) => c.no)
    if (independentClaims.length > 1) {
      warnings.push(`检测到 ${independentClaims.length} 项独立权利要求，仅自动分析权利要求 ${analyzedClaimNo}；权利要求 ${unanalyzedIndependentClaims.join('、')} 未自动分析，请人工补充`)
    }
    const target = {
      publicationNumber: parsed.publicationNumber,
      applicationNumber: parsed.applicationNumber,
      title: parsed.title,
      applicant: parsed.applicant,
      publicationDate: parsed.publicationDate,
      priorityDate: parsed.priorityDate,
      applicationDate: parsed.applicationDate,
      ipc: parsed.ipc,
      cpc: parsed.cpc,
      source: parsed.source?.kind === 'file' ? 'file' : parsed.source?.kind || 'text',
      fileName: parsed.source?.fileName,
      bytes: parsed.source?.bytes,
      sha256: parsed.source?.sha256,
      sourceKind: parsed.source?.kind,
      independentClaimNo: analyzedClaimNo,
      independentClaimCount: independentClaims.length || (primaryClaim ? 1 : 0),
      independentClaims: independentClaimInfos,
      analyzedClaimNos: [analyzedClaimNo],
      unanalyzedIndependentClaims,
      dependentClaimCount: (parsed.dependentClaims || []).length,
      targetDetailFetched: Boolean(targetDetail),
      targetDetailNotes,
    }
    const baseManifest = {
      runId,
      plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
      generatedAt,
      created,
      target,
      cutoff,
      dateContext,
      privacy: { ...privacy, audit: privacy.audit.slice(0, 50), auditTotal: privacy.audit.length },
      features: features.map((f) => ({
        id: f.id,
        text: f.text,
        essential: f.essential,
        core: f.core,
        keywords: f.keywords,
        keywordsEn: f.keywordsEn,
        keywordsManual: f.keywordsManual,
        keywordsAuto: f.keywordsAuto,
        keywordsSource: f.keywordsSource,
        keywordsEnManual: f.keywordsEnManual,
        keywordsEnAuto: f.keywordsEnAuto,
        keywordsEnSource: f.keywordsEnSource,
      })),
      featuresSource,
      featureCount: features.length,
      featuresTruncated,
      featuresDropped,
      featureWarnings,
      queries: { count: queriesBundle.queries.length, bundle: queriesBundle, executed },
      sources: sourceStatus,
      counts: {
        raw: mergedRaw.length,
        eligible: filtered.eligible.length,
        top: topWithScores.length,
        detailed: matrix.length,
        conflictApplications: conflictWithLabels.length,
        conflictUnknown: conflictUnknownWithLabels.length,
        undated: undatedWithLabels.length,
        excluded: filtered.excluded.length,
        duplicates: filtered.duplicates.length,
      },
      decision: {
        label: advice.label,
        xCandidates: advice.xCandidates,
        yCandidates: advice.yCandidates,
        aCandidates: advice.aCandidates,
        summary: advice.summary,
        note: advice.note,
      },
      warnings: uniq(warnings),
      needsInput: [],
      versions: {
        plugin: PLUGIN_VERSION,
        rules: RULES_VERSION,
        features: queriesBundle.rulesVersion,
        parser: parsed.source?.parser || 'text-rules',
        node: process.version,
        reportFormat: 'report-v1',
      },
      disclaimer: DISCLAIMER,
    }
    const manifest = { ...baseManifest }

    const candidatesOut = { runId, generatedAt, cutoff, dateContext, target, candidates: topWithScores, conflictApplications: conflictWithLabels, conflictUnknown: conflictUnknownWithLabels, undated: undatedWithLabels, excluded: filtered.excluded, duplicates: filtered.duplicates }
    const matrixOut = { runId, generatedAt, features, advice, matrix }
    const queriesOut = { runId, generatedAt, cutoff, ...queriesBundle, executed, sources: sourceStatus }
    const adviceOut = { runId, generatedAt, ...advice, note: advice.note }

    const reportMd = renderReport({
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
      queriesExecuted: executed,
      candidates: topWithScores,
      conflictApplications: conflictWithLabels,
      conflictUnknown: conflictUnknownWithLabels,
      undated: undatedWithLabels,
      excluded: filtered.excluded,
      duplicates: filtered.duplicates,
      matrix,
      advice,
      manifest: { files: Object.fromEntries(FILES.map((f) => [f, f])) },
      timings: { ...timings },
      warnings: uniq(warnings),
      needsInput: [],
    })

    const files = {}
    writeText(path.join(reportDir, 'report.md'), reportMd)
    writeJson(path.join(reportDir, 'candidates.json'), candidatesOut)
    writeJson(path.join(reportDir, 'matrix.json'), matrixOut)
    writeJson(path.join(reportDir, 'queries.json'), queriesOut)
    writeJson(path.join(reportDir, 'advice_draft.json'), adviceOut)
    writeText(path.join(reportDir, 'candidates.csv'), candidatesCsv(topWithScores))
    writeText(path.join(reportDir, 'matrix.csv'), matrixCsv(matrix))
    writeText(path.join(reportDir, 'audit.jsonl'), privacy.audit.map((a) => JSON.stringify(a)).join('\n') + (privacy.audit.length ? '\n' : ''))
    for (const f of [...FILES, 'audit.jsonl']) {
      const h = sha256File(path.join(reportDir, f))
      if (h) files[f] = h
    }
    timings.reportMs = Date.now() - tReport
    timings.totalMs = Date.now() - t0
    manifest.files = files
    manifest.timings = { ...timings }
    manifest.elapsedMs = timings.totalMs
    writeJson(path.join(reportDir, 'manifest.json'), manifest)
    store.recordLastRun({ runId, at: generatedAt, target: parsed.publicationNumber || parsed.applicationNumber || parsed.source?.fileName || 'case', privacy: decision.mode, candidates: topWithScores.length, label: advice.label, reportDir })

    const result = {
      ok: true,
      runId,
      reportDir,
      reportPath: path.join(reportDir, 'report.md'),
      files: Object.keys(files),
      manifest,
      target,
      cutoff,
      dateContext,
      privacy,
      features,
      featuresSource,
      queries: queriesOut,
      sourceStatus,
      candidates: topWithScores,
      conflictApplications: conflictWithLabels,
      conflictUnknown: conflictUnknownWithLabels,
      undated: undatedWithLabels,
      excluded: filtered.excluded,
      duplicates: filtered.duplicates,
      matrix,
      advice,
      timings,
      warnings: uniq(warnings),
      needsInput: [],
    }
    result.summaryText = formatReviewSummary(result)
    return result
  }

  // ───────────────────────────── search ─────────────────────────────

  async function search(req = {}) {
    const t0 = Date.now()
    const cfg = getConfig()
    const { src } = getSources()
    const query = String(req.query || '').trim()
    if (!query) throw new UserError('patent_search 需要 query')
    const requested = normalizeSourceList(req.sources, cfg.sources)
    const maxResults = clampInt(req.max_results, 1, 30, 10)
    // Config-level strict privacy mode is binding for every tool entry point.
    const strictByConfig = cfg.privacyMode === 'strict' || req.privacy === 'strict'
    const offline = req.offline === true || strictByConfig
    const offlineNote = strictByConfig && req.offline !== true ? 'strict/隐私模式：仅读本地缓存，未命中（未外呼）' : '离线/缓存未命中（未外呼）'
    if (strictByConfig && req.refresh === true) {
      throw new PrivacyViolationError('patent_search', 'strict')
    }
    const sources = requested
    const sourceStatus = {}
    const outboundAudit = []
    const items = []
    const perSource = await Promise.all(
      sources.map(async (name) => {
        const started = Date.now()
        const enabled = Boolean(cfg.sources[name]) && requested.includes(name)
        const entry = { source: name, enabled, configured: name === 'localCn' ? false : name === 'webSearch' ? true : sourceConfigured(name), status: 'disabled', hits: 0, requests: 0, durationMs: 0, cached: false, note: '' }
        if (!enabled) {
          entry.note = `设置中已关闭（${name}）：不发 HTTP`
          return { entry, items: [], audit: [] }
        }
        if (name === 'localCn') {
          entry.status = 'not_available'
          entry.note = '占位：本地 CN 全量库未接入'
          return { entry, items: [], audit: [] }
        }
        if (strictByConfig && name === 'webSearch') {
          entry.status = 'disabled'
          entry.note = 'strict/隐私模式：禁止外部 web 搜索（不发 HTTP）'
          return { entry, items: [], audit: [] }
        }
        if ((name === 'epoOps' && !sourceConfigured('epoOps')) || (name === 'uspto' && !sourceConfigured('uspto'))) {
          entry.status = 'not_configured'
          entry.note = '未配置凭据'
          return { entry, items: [], audit: [] }
        }
        try {
          let r
          if (name === 'googlePatents') r = await src.googlePatents.search(query, { language: req.language === 'en' ? 'en' : 'zh', num: maxResults, offline, refresh: req.refresh === true })
          else if (name === 'openAlex') r = await src.openAlex.search(query, { num: maxResults, offline, refresh: req.refresh === true })
          else if (name === 'epoOps') r = await src.epoOps.search(query, { num: maxResults, offline, refresh: req.refresh === true })
          else if (name === 'uspto') r = await src.uspto.search(query, { num: maxResults, offline, refresh: req.refresh === true })
          else if (name === 'webSearch') r = await src.webSearch.search(query, { maxResults, offline })
          else r = { items: [], total: 0 }
          const rItems = (r.items || []).map((it) => ({ ...it, source: it.source || name }))
          entry.requests = (r.attempts || []).length
          entry.hits = rItems.length
          entry.cached = Boolean(r.cached)
          entry.status = rItems.length ? 'ok' : r.offlineMiss ? 'no_results' : 'no_results'
          entry.note = r.offlineMiss ? offlineNote : r.cached ? (offline ? 'strict/离线：缓存命中（未外呼）' : '缓存命中') : ''
          entry.durationMs = Date.now() - started
          return { entry, items: rItems, audit: (r.attempts || []).map((a) => ({ ...a, source: name, url: a.url || r.url })) }
        } catch (error) {
          const code = error?.code || ''
          const errAttempts = Array.isArray(error?.attempts) ? error.attempts : []
          entry.requests = errAttempts.length
          const isBlocked = code === 'PROVIDER_BLOCKED' || code === 'HTTP_503_ANTIBOT' || Boolean(error?.blocked)
          entry.status = isBlocked ? 'blocked' : code === 'TIMEOUT' ? 'timeout' : code === 'NOT_CONFIGURED' ? 'not_configured' : 'error'
          entry.note = redactSecrets([errorMessage(error), error?.note].filter(Boolean).join('；')).slice(0, 300)
          entry.durationMs = Date.now() - started
          return { entry, items: [], audit: errAttempts.map((a) => ({ ...a, source: name, url: a.url || error?.url })) }
        }
      }),
    )
    for (const r of perSource) {
      sourceStatus[r.entry.source] = r.entry
      items.push(...r.items)
      outboundAudit.push(...r.audit)
    }
    store.recordSourceHealth(sourceStatus)
    const deduped = []
    const seen = new Set()
    for (const raw of items) {
      const c = normalizeCandidate(raw)
      if (!c) continue
      const key = c.publicationNumber || c.recordId || c.url
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(c)
    }
    const limited = deduped.slice(0, maxResults)
    const durationMs = Date.now() - t0
    return {
      ok: true,
      query,
      privacyMode: offline ? 'strict' : 'standard',
      offline,
      candidates: limited,
      sourceStatus,
      outboundAudit,
      outboundRequests: outboundAudit.length,
      durationMs,
      generatedAt: nowIso(),
      seeds: limited.map(seedOf),
    }
  }

  // ───────────────────────────── get / expand ─────────────────────────────

  async function get(req = {}) {
    const cfg = getConfig()
    const pub = normalizePublicationNumber(req.publication_number)
    if (!pub) throw new UserError(`公开号格式无法识别：${req.publication_number}`)
    if (!cfg.sources.googlePatents) throw new UserError('googlePatents 搜索源已在设置中关闭：无法抓取详情（尊重源开关，不发请求）。可在「专利审查设置」开启后重试。')
    const strictNow = cfg.privacyMode === 'strict' || req.privacy === 'strict'
    const offline = req.offline === true || strictNow
    const { src } = getSources()
    if (strictNow && req.refresh === true) {
      // Explicit online refresh is refused in strict mode; read cache only.
      throw new PrivacyViolationError('googlePatents', 'strict')
    }
    const r = await src.googlePatents.get(pub, { offline, refresh: req.refresh === true, language: req.language })
    return { ok: true, publicationNumber: pub, detail: r.detail, cached: Boolean(r.cached), offline, privacyMode: offline ? 'strict' : 'standard', attempts: r.attempts || [], sections: req.sections || ['summary', 'claims', 'citations', 'legal'] }
  }

  async function expand(req = {}) {
    const cfg = getConfig()
    const pub = normalizePublicationNumber(req.publication_number)
    if (!pub) throw new UserError(`公开号格式无法识别：${req.publication_number}`)
    if (!cfg.sources.googlePatents) throw new UserError('googlePatents 搜索源已在设置中关闭：无法扩展同族/引证（尊重源开关，不发请求）。')
    const strictNow = cfg.privacyMode === 'strict' || req.privacy === 'strict'
    const offline = req.offline === true || strictNow
    if (strictNow && req.refresh === true) {
      throw new PrivacyViolationError('googlePatents', 'strict')
    }
    const { src } = getSources()
    const via = req.via || 'family'
    const r = await src.googlePatents.expand(pub, via, { max: req.max || 20, offline, refresh: req.refresh === true })
    return { ok: true, ...r, offline }
  }

  // ───────────────────────────── compare ─────────────────────────────

  async function compare(req = {}) {
    const t0 = Date.now()
    const cfg = getConfig()
    const { src } = getSources()
    const prepared = await prepare({
      file_path: req.file_path,
      text: req.text,
      publication_number: req.publication_number,
      cutoff_date: req.cutoff_date,
      features_json: req.features_json,
      privacy: req.privacy || 'auto',
      allow_online: req.allow_online === true,
      offline: req.offline === true,
    })
    let { parsed, features, featuresSource, cutoff, decision } = prepared
    if (cutoff?.missing || !cutoff?.date) {
      // Zero outbound: without cutoff we do not fetch target detail or any candidate.
      return {
        ok: true,
        needsInput: ['cutoff：缺少申请日与优先权日/未传 cutoff_date，无法判断候选是否属于现有技术，本次不取详情、不输出 X/Y 结论。请提供申请日/优先权日或显式传 cutoff_date（YYYY-MM-DD）。'],
        target: { publicationNumber: parsed.publicationNumber, title: parsed.title, file: parsed.source?.fileName, sourceKind: parsed.source?.kind },
        cutoff: undefined,
        privacy: { ...decision, outboundRequests: 0, allowOnline: req.allow_online === true, audit: [] },
        features,
        featuresSource,
        dateContext: { cutoff: undefined, applicationDate: parsed.applicationDate, applicationDateSource: parsed.applicationDate ? 'application' : 'missing', country: countryOfTarget(parsed) },
        rows: [],
        advice: { label: 'none', xCandidates: [], yCandidates: [], aCandidates: [], candidateLabels: {}, featuresTotal: features.length, summary: '缺少 cutoff，未生成 X/Y/A 结论', note: '未按日期过滤前不输出 X/Y 结论。' },
        durationMs: Date.now() - t0,
        note: '缺少 cutoff：需提供申请日/优先权日或 cutoff_date 后才能对照并给出 X/Y 草稿。',
      }
    }
    if (!features.length && parsed.source?.kind === 'publication_number' && decision.mode === 'standard' && cfg.sources.googlePatents) {
      try {
        const r = await src.googlePatents.get(parsed.publicationNumber, { refresh: req.refresh === true })
        mergeTargetDetail(parsed, r.detail)
        const override2 = normalizeFeaturesOverride(req.features_json)
        features = override2 || splitFeatures((parsed.independentClaims || [])[0]?.text || '')
        featuresSource = override2 ? 'override(features_json)' : 'rule'
        cutoff = parsed.cutoff
      } catch (error) {
        throw new UserError(`无法取得目标 ${parsed.publicationNumber} 的权要：${errorMessage(error)}`)
      }
    }
    if (!features.length) throw new UserError('patent_compare 需要可拆出特征的文本/文件，或 features_json（公开号输入需同时提供文本/features_json 且能取得权要）')
    const candPubs = uniq((Array.isArray(req.candidates) ? req.candidates : typeof req.candidates === 'string' ? req.candidates.split(/[\s,，;；]+/) : []).map(normalizePublicationNumber).filter(Boolean))
    if (!candPubs.length) throw new UserError('patent_compare 需要 candidates（候选公开号数组）')
    const offline = req.offline === true || decision.mode === 'strict'
    const cutoffDate = cutoff?.date
    const applicationDate = parsed.applicationDate || cutoffDate
    const targetCountry = countryOfTarget(parsed)
    if (!cutoffDate) {
      // No cutoff: we cannot tell prior art from later publications, so no X/Y.
      return {
        ok: true,
        needsInput: ['cutoff：缺少申请日与优先权日/未传 cutoff_date，无法判断候选是否属于现有技术，本次不输出 X/Y 结论。请提供申请日/优先权日或显式传 cutoff_date（YYYY-MM-DD）。'],
        target: { publicationNumber: parsed.publicationNumber, title: parsed.title, file: parsed.source?.fileName, sourceKind: parsed.source?.kind },
        cutoff: undefined,
        privacy: { ...decision, outboundRequests: 0, allowOnline: req.allow_online === true, audit: [] },
        features,
        featuresSource,
        dateContext: { cutoff: undefined, applicationDate: parsed.applicationDate, applicationDateSource: parsed.applicationDate ? 'application' : 'missing', country: targetCountry },
        rows: [],
        advice: { label: 'none', xCandidates: [], yCandidates: [], aCandidates: [], candidateLabels: {}, featuresTotal: features.length, summary: '缺少 cutoff，未生成 X/Y/A 结论', note: '未按日期过滤前不输出 X/Y 结论。' },
        durationMs: Date.now() - t0,
        note: '缺少 cutoff：需提供申请日/优先权日或 cutoff_date 后才能对照并给出 X/Y 草稿。',
      }
    }
    const rows = []
    const compareAudit = []
    for (const pub of candPubs.slice(0, 10)) {
      const baseCand = normalizeCandidate({ publicationNumber: pub, url: `https://patents.google.com/patent/${pub}/${pub.startsWith('CN') ? 'zh' : 'en'}`, source: 'googlePatents' })
      if (parsed.publicationNumber && baseCand.publicationNumber && baseCand.publicationNumber === parsed.publicationNumber) {
        rows.push({ publicationNumber: pub, title: undefined, url: baseCand.url, candidate: baseCand, dateEligible: false, dateStatus: 'excluded', dateReason: 'target_itself', label: '自身（非对比文件）', matrix: evaluateCandidate({ candidate: baseCand, detail: { fetchStatus: 'fetch_error', error: '候选为待审专利自身（同号/同族基础号）：不参与对照' }, features, url: baseCand.url }), fetchError: undefined })
        continue
      }
      let detail
      let fetchError
      if (!cfg.sources.googlePatents) {
        fetchError = 'googlePatents 已在设置中关闭：未抓取候选详情（不发请求）'
      } else {
        try {
          const r = await src.googlePatents.get(pub, { offline, refresh: req.refresh === true })
          detail = r.detail
          for (const a of r.attempts || []) compareAudit.push({ ...a, source: 'googlePatents', queryId: 'compare:' + pub })
        } catch (error) {
          fetchError = redactSecrets([errorMessage(error), error?.note].filter(Boolean).join('；'))
          for (const a of error?.attempts || []) compareAudit.push({ ...a, source: 'googlePatents', queryId: 'compare:' + pub, url: a.url || error?.url })
        }
      }
      const cand = normalizeCandidate({
        publicationNumber: pub,
        title: detail?.title || undefined,
        publicationDate: detail?.publicationDate || undefined,
        priorityDate: detail?.priorityDate || undefined,
        applicationDate: detail?.applicationDate || undefined,
        url: `https://patents.google.com/patent/${pub}/${pub.startsWith('CN') ? 'zh' : 'en'}`,
        source: 'googlePatents',
      })
      const classified = classifyCandidateDates(cand, cutoffDate, applicationDate, { country: targetCountry })
      const dateEligible = classified.dateStatus === 'before' && !classified.conflictApplication
      const dateStatus = classified.dateStatus === 'unknown' ? 'unknown' : dateEligible ? 'eligible' : classified.conflictApplication ? 'conflict_application' : 'excluded'
      const dateReason =
        dateStatus === 'eligible'
          ? `公开日 ${cand.publicationDate} < cutoff ${cutoffDate}，属现有技术候选`
          : dateStatus === 'conflict_application'
            ? `申请日 ${cand.applicationDate} < 本申请申请日 ${applicationDate} 且 公开日 ${cand.publicationDate} ≥ 本申请申请日，属抵触申请候选（单列，不参与 X/Y）`
            : dateStatus === 'unknown'
              ? '候选公开日未知（或仅有年份）：无法确认现有技术资格，不参与 X/Y'
              : `公开日 ${cand.publicationDate || 'unknown'} ≥ cutoff ${cutoffDate}${cand.publicationDate === cutoffDate ? '（等于 cutoff 不算现有技术）' : ''}：不参与 X/Y`
      const ev = evaluateCandidate({ candidate: cand, detail: detail || { fetchStatus: 'fetch_error', error: fetchError }, features, url: cand.url, fetchedAt: detail?.fetchedAt })
      rows.push({
        publicationNumber: pub,
        title: detail?.title,
        url: cand.url,
        candidate: { publicationNumber: pub, publicationDate: cand.publicationDate, priorityDate: cand.priorityDate, applicationDate: cand.applicationDate },
        dateEligible,
        dateStatus,
        dateStatusRaw: classified.dateStatus,
        conflictApplication: classified.conflictApplication,
        dateReason,
        dateNote: classified.otherJurisdictionConflict ? `申请日在先、公开在后的${classified.candidateCountry}文献（非${targetCountry}抵触申请）；按公开日≥cutoff排除` : undefined,
        detail: detail ? { title: detail.title, abstract: detail.abstract, claims: detail.claims, descriptionText: detail.descriptionText, fetchedAt: detail.fetchedAt, fetchStatus: detail.fetchStatus, error: detail.error } : undefined,
        matrix: ev,
        fetchError,
      })
    }
    // Only date-eligible candidates participate in X/Y/A advice.
    const eligibleRows = rows.filter((r) => r.dateEligible)
    const matrix = eligibleRows.map((r) => r.matrix)
    const advice = buildAdvice({ features, matrix })
    for (const r of rows) {
      if (!r.dateEligible) r.label = r.dateStatus === 'conflict_application' ? '抵触申请（单列）' : r.dateStatus === 'unknown' ? '公开日 unknown（不参与 X/Y）' : r.dateReason === 'target_itself' ? '自身（非对比文件）' : '非现有技术（不参与 X/Y）'
      else r.label = advice.candidateLabels[r.publicationNumber] || '—'
    }
    return {
      ok: true,
      target: { publicationNumber: parsed.publicationNumber, title: parsed.title, file: parsed.source?.fileName, sourceKind: parsed.source?.kind },
      cutoff: cutoffDate,
      dateContext: { cutoff: cutoffDate, applicationDate, applicationDateSource: parsed.applicationDate ? 'application' : 'cutoff_fallback', country: targetCountry },
      privacy: { ...decision, outboundRequests: compareAudit.length, allowOnline: req.allow_online === true, audit: compareAudit },
      features,
      featuresSource,
      rows,
      advice,
      outboundRequests: compareAudit.length,
      outboundAudit: compareAudit,
      privacy: { ...decision, outboundRequests: compareAudit.length, allowOnline: req.allow_online === true, audit: compareAudit },
      durationMs: Date.now() - t0,
      note: '特征对照仅逐字文本匹配 + 关键词部分重合；未命中/未核验不等于未公开。已按 cutoff 过滤：公开日 ≥ cutoff、公开日 unknown、抵触申请及待审专利自身均不参与 X/Y 评价（单列说明）。',
    }
  }

  // ───────────────────────────── report ─────────────────────────────

  function resolveReportDir({ report_dir, case_id }) {
    const cfg = getConfig()
    const reportsDir = store.resolveReportsDir(cfg)
    if (report_dir) {
      const resolved = path.resolve(String(report_dir))
      const m = readJsonSafe(path.join(resolved, 'manifest.json'))
      if (!isInside(reportsDir, resolved) && m?.plugin?.name !== PLUGIN_NAME) {
        throw new UserError(`报告目录必须位于报告根目录内（${reportsDir}）或是本插件生成的报告目录`)
      }
      return resolved
    }
    if (case_id) {
      const caseStr = String(case_id)
      if (caseStr.includes('/') || caseStr.includes('\\') || caseStr.includes('..') || path.isAbsolute(caseStr)) throw new UserError(`非法 case_id：${caseStr}`)
      const exact = path.join(reportsDir, String(case_id))
      if (fs.existsSync(path.join(exact, 'manifest.json'))) return exact
      if (fs.existsSync(reportsDir)) {
        const hit = fs.readdirSync(reportsDir, { withFileTypes: true }).find((d) => d.isDirectory() && d.name.startsWith(String(case_id)))
        if (hit) return path.join(reportsDir, hit.name)
        for (const d of fs.readdirSync(reportsDir, { withFileTypes: true })) {
          if (!d.isDirectory()) continue
          const m = readJsonSafe(path.join(reportsDir, d.name, 'manifest.json'))
          if (m?.runId === case_id) return path.join(reportsDir, d.name)
        }
      }
      throw new UserError(`未找到报告：${case_id}`)
    }
    throw new UserError('patent_report 需要 report_dir 或 case_id；列出最近报告可用 action=list')
  }

  async function report(req = {}) {
    const action = req.action || 'read'
    const cfg = getConfig()
    const reportsDir = store.resolveReportsDir(cfg)
    if (action === 'list') {
      const dirs = fs.existsSync(reportsDir) ? fs.readdirSync(reportsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []
      const entries = []
      for (const name of dirs) {
        const m = readJsonSafe(path.join(reportsDir, name, 'manifest.json'))
        if (!m) continue
        entries.push({ dir: path.join(reportsDir, name), runId: m.runId, generatedAt: m.generatedAt, target: m.target?.publicationNumber || m.target?.fileName || 'case', privacy: m.privacy?.mode, candidates: m.counts?.top, label: m.decision?.label, reportPath: path.join(reportsDir, name, 'report.md') })
      }
      entries.sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')))
      return { ok: true, action, reportsDir, entries: entries.slice(0, clampInt(req.limit, 1, 100, 20)), total: entries.length }
    }
    const dir = resolveReportDir(req)
    const manifest = readJsonSafe(path.join(dir, 'manifest.json'))
    if (!manifest) throw new UserError(`目录中没有 manifest.json，不是本插件报告目录：${dir}`)
    if (manifest.plugin?.name !== PLUGIN_NAME) throw new UserError(`不是本插件生成的报告目录：${dir}`)
    if (action === 'read') {
      const md = fs.existsSync(path.join(dir, 'report.md')) ? fs.readFileSync(path.join(dir, 'report.md'), 'utf8') : ''
      return { ok: true, action, reportDir: dir, manifest, reportMd: md, files: fs.readdirSync(dir) }
    }
    if (action === 'export') {
      const format = ['md', 'json', 'csv', 'all'].includes(req.format) ? req.format : 'all'
      const outDir = req.out_dir ? path.resolve(String(req.out_dir)) : dir
      const wanted = []
      if (format === 'md' || format === 'all') wanted.push('report.md')
      if (format === 'csv' || format === 'all') wanted.push('candidates.csv', 'matrix.csv')
      if (format === 'json' || format === 'all') wanted.push('candidates.json', 'matrix.json', 'queries.json', 'advice_draft.json', 'manifest.json')
      // Refuse to overwrite unrelated existing files: use a fresh subdirectory if non-empty.
      let targetDir = outDir
      let nonEmpty = false
      try {
        nonEmpty = fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0
      } catch {}
      if (nonEmpty) targetDir = path.join(outDir, `patent-review-export-${stamp()}-${randomId(4)}`)
      ensureDir(targetDir)
      const exported = []
      for (const f of wanted) {
        const src = path.join(dir, f)
        if (!fs.existsSync(src)) continue
        const dst = path.join(targetDir, f)
        if (path.resolve(src) !== path.resolve(dst)) {
          if (fs.existsSync(dst)) throw new UserError(`导出目标文件已存在，拒绝覆盖：${dst}`)
          fs.copyFileSync(src, dst)
        }
        exported.push(dst)
      }
      return { ok: true, action, reportDir: dir, outDir: targetDir, format, exported }
    }
    throw new UserError(`未知 report action：${action}（read|export|list）`)
  }

  // ───────────────────────────── config ─────────────────────────────

  async function config(req = {}) {
    const action = req.action || 'get'
    if (action === 'get' || action === 'status') {
      return { ok: true, action, ...withProxyState(store.getPublicConfig()) }
    }
    if (action === 'set') {
      if (req.patch !== undefined) store.applyPatch(req.patch)
      if (req.credentials !== undefined) store.applyCredentialPatch(req.credentials)
      if (Array.isArray(req.clearCredentials)) store.clearCredentials(req.clearCredentials)
      return { ok: true, action, ...withProxyState(store.getPublicConfig()) }
    }
    if (action === 'reset') {
      store.resetConfig()
      return { ok: true, action, ...withProxyState(store.getPublicConfig()) }
    }
    if (action === 'test') {
      const result = await testConnection(req.source)
      return { ok: true, action, ...result, ...withProxyState(store.getPublicConfig()) }
    }
    if (action === 'testProxy' || action === 'proxyTest' || action === 'proxy-test') {
      const result = await testProxy()
      const pub = withProxyState(store.getPublicConfig())
      const described = result.proxy || null
      // Keep the API envelope `ok:true`; the probe's own ok/status live under `proxyTest` and as top-level fields.
      return {
        ok: true,
        action,
        ...pub,
        ...result,
        ok: true,
        proxy: { ...pub.proxy, ...(described || {}), resolved: described || pub.proxy?.resolved || null },
        proxyTest: result,
      }
    }
    throw new UserError(`未知 config action：${action}（get|set|reset|test|testProxy）`)
  }

  async function testConnection(sourceName) {
    const cfg = getConfig()
    const { src } = getSources()
    const names = sourceName ? [sourceName] : SOURCE_NAMES
    const results = {}
    for (const name of names) {
      if (!SOURCE_NAMES.includes(name)) throw new UserError(`未知搜索源：${name}`)
      if (!cfg.sources[name]) {
        results[name] = { status: 'disabled', note: '设置中已关闭（未发请求）', requests: 0, errorCode: '', via: '', proxyHost: '', hint: '' }
        continue
      }
      if (cfg.privacyMode === 'strict') {
        results[name] = { status: 'disabled', note: 'privacyMode=strict：零外网，连通测试不发起请求（需先切回 auto/standard）', requests: 0, errorCode: '', via: '', proxyHost: '', hint: '' }
        continue
      }
      const t = Date.now()
      // refresh:true bypasses the cache so a previously seeded cache hit cannot masquerade as live connectivity.
      const probe = {
        googlePatents: () => src.googlePatents.search('sodium ion battery', { language: 'en', num: 1, refresh: true }),
        openAlex: () => src.openAlex.search('sodium ion battery', { num: 1, refresh: true }),
        epoOps: () => src.epoOps.search('ta all "battery"', { num: 1, refresh: true }),
        uspto: () => src.uspto.search('battery', { num: 1, refresh: true }),
        webSearch: () => src.webSearch.search('sodium ion battery patent', { maxResults: 1 }),
        localCn: () => src.localCn.search(),
      }[name]
      try {
        const r = await probe()
        const routeAttempt = (r.attempts || []).find((a) => a.via)
        const via = routeAttempt?.via || ''
        const proxyHost = (r.attempts || []).find((a) => a.proxyHost)?.proxyHost || ''
        const routeNote = via ? `via=${via}${proxyHost ? ` proxy=${proxyHost}` : ''}` : ''
        results[name] = {
          status: r.notAvailable ? 'not_available' : 'ok',
          hits: (r.items || []).length,
          requests: (r.attempts || []).length,
          durationMs: Date.now() - t,
          note: redactSecrets([String(r.note || ''), routeNote].filter(Boolean).join('；')).slice(0, 300),
          errorCode: '',
          via,
          proxyHost,
          hint: '',
        }
      } catch (error) {
        const blocked = error?.code === 'PROVIDER_BLOCKED' || error?.code === 'HTTP_503_ANTIBOT' || Boolean(error?.blocked)
        const routeAttempt = (error?.attempts || []).find((a) => a.via)
        const via = error?.via || routeAttempt?.via || ''
        const proxyHost = error?.proxyHost || (error?.attempts || []).find((a) => a.proxyHost)?.proxyHost || ''
        const errorCode = error?.errorCode || (error?.code && !['NETWORK', 'TIMEOUT', 'NOT_CONFIGURED', 'PROVIDER_BLOCKED', 'CACHE_MISS'].includes(error.code) ? error.code : '')
        const hint = error?.hint || ''
        const routeNote = via ? `via=${via}${proxyHost ? ` proxy=${proxyHost}` : ''}` : ''
        results[name] = {
          status: blocked ? 'blocked' : error?.code === 'NOT_CONFIGURED' ? 'not_configured' : error?.code === 'TIMEOUT' ? 'timeout' : 'error',
          note: redactSecrets([errorMessage(error), error?.note, hint, routeNote].filter(Boolean).join('；')).slice(0, 400),
          requests: (error?.attempts || []).length,
          durationMs: Date.now() - t,
          errorCode: errorCode ? String(errorCode) : '',
          via,
          proxyHost,
          hint: redactSecrets(String(hint)).slice(0, 300),
        }
      }
    }
    store.recordSourceHealth(results)
    return { tested: results, testedAt: nowIso() }
  }

  function proxyProbeUrl() {
    const base = String(endpoints?.openAlex?.base || 'https://api.openalex.org').replace(/\/+$/, '')
    return `${base}/works?search=battery&per-page=1`
  }

  /**
   * Probe the currently configured proxy with a single low-risk GET.
   * - strict: zero outbound (requests 0)
   * - off / auto without proxy / manual empty: no request, status no_proxy
   * - proxy: at most ONE attempt; any HTTP response proves the tunnel works
   */
  async function testProxy() {
    const cfg = getConfig()
    if (cfg.privacyMode === 'strict') {
      return {
        ok: false,
        status: 'disabled',
        httpStatus: null,
        via: 'direct',
        proxyHost: '',
        proxy: null,
        durationMs: 0,
        requests: 0,
        errorCode: '',
        hint: '',
        note: 'privacyMode=strict：零外网，不测试代理（未发请求；需先切回 auto/standard）',
      }
    }
    const transport = getTransport(cfg)
    const probeUrl = proxyProbeUrl()
    const started = Date.now()
    const desc = () => {
      try {
        return transport.describe()
      } catch {
        return null
      }
    }
    let route
    try {
      route = await transport.resolve(probeUrl)
    } catch (error) {
      const errorCode = error?.errorCode || error?.code || 'PROXY_UNAVAILABLE'
      return {
        ok: false,
        status: 'proxy_unreachable',
        httpStatus: null,
        via: 'proxy',
        proxyHost: '',
        proxy: desc(),
        durationMs: Date.now() - started,
        requests: 0,
        errorCode,
        hint: redactSecrets(String(error?.hint || networkHint(errorCode, { via: 'proxy' }))).slice(0, 300),
        note: redactSecrets(errorMessage(error)).slice(0, 300),
      }
    }
    const injected = Boolean(desc()?.injected)
    if (!route || route.via !== 'proxy') {
      return {
        ok: true,
        status: 'no_proxy',
        httpStatus: null,
        via: route?.via || 'direct',
        proxyHost: route?.proxyHost || '',
        proxy: desc(),
        durationMs: Date.now() - started,
        requests: 0,
        errorCode: '',
        hint: '',
        note: injected
          ? '当前使用调用方注入的 fetch 实现（不叠加代理），未发代理测试请求'
          : '当前为直连（代理关闭 / 未配置手动地址 / 自动解析不到代理或命中不走代理），未发测试请求',
      }
    }
    if (route.errorCode || route.error) {
      const err = route.error || { code: route.errorCode || 'PROXY_UNAVAILABLE', message: '代理不可用', hint: networkHint(route.errorCode || 'PROXY_UNAVAILABLE', { via: 'proxy' }) }
      return {
        ok: false,
        status: 'proxy_unreachable',
        httpStatus: null,
        via: 'proxy',
        proxyHost: route.proxyHost || '',
        proxy: desc(),
        durationMs: Date.now() - started,
        requests: 0,
        errorCode: err.code || route.errorCode || 'PROXY_UNAVAILABLE',
        hint: redactSecrets(String(err.hint || networkHint(err.code || 'PROXY_UNAVAILABLE', { via: 'proxy' }))).slice(0, 300),
        note: redactSecrets(String(err.message || '代理不可用')).slice(0, 300),
      }
    }
    const attempts = []
    try {
      const res = await fetchText(transport.fetch, probeUrl, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'dsh-patent-review/0.1 (proxy probe; mailto:patent-review@example.invalid)',
        },
        timeoutMs: Number(cfg.timeoutMs ?? 20000),
        retries: 0,
        onAttempt: (a) => attempts.push(a),
        label: '代理测试',
      })
      const via = attempts.find((a) => a.via)?.via || 'proxy'
      const proxyHost = attempts.find((a) => a.proxyHost)?.proxyHost || route.proxyHost || ''
      return {
        ok: true,
        status: 'ok',
        httpStatus: res.status,
        via,
        proxyHost,
        proxy: desc(),
        durationMs: Date.now() - started,
        requests: attempts.length,
        errorCode: '',
        hint: '',
        note: `经代理访问目标站点成功（HTTP ${res.status}）`,
      }
    } catch (error) {
      const errAttempts = Array.isArray(error?.attempts) && error.attempts.length ? error.attempts : attempts
      const via = error?.via || errAttempts.find((a) => a.via)?.via || 'proxy'
      const proxyHost = error?.proxyHost || errAttempts.find((a) => a.proxyHost)?.proxyHost || route.proxyHost || ''
      const httpStatus = Number(error?.status || 0)
      if (httpStatus === 407) {
        const hint = networkHint('PROXY_AUTH', { via: 'proxy' })
        return {
          ok: false,
          status: 'proxy_auth',
          httpStatus: 407,
          via,
          proxyHost,
          proxy: desc(),
          durationMs: Date.now() - started,
          requests: errAttempts.length,
          errorCode: 'PROXY_AUTH',
          hint,
          note: '代理认证失败（HTTP 407）：请检查设置→网络代理中的代理用户名/密码',
        }
      }
      if (httpStatus > 0) {
        // Any HTTP response means the proxy tunnel worked; 503/429/403 is the target, not the proxy.
        const anti = error?.antiBot ? '（疑似反自动化/限流页）' : ''
        return {
          ok: true,
          status: 'target_blocked',
          httpStatus,
          via,
          proxyHost,
          proxy: desc(),
          durationMs: Date.now() - started,
          requests: errAttempts.length,
          errorCode: '',
          hint: '',
          note: `目标站点返回 HTTP ${httpStatus}${anti}，代理链路可达（非代理失败）`,
        }
      }
      const errorCode = error?.errorCode || networkCode(error, { via, proxy: true })
      const hint = error?.hint || networkHint(errorCode, { via: 'proxy' })
      return {
        ok: false,
        status: errorCode === 'PROXY_AUTH' ? 'proxy_auth' : 'proxy_unreachable',
        httpStatus: null,
        via,
        proxyHost,
        proxy: desc(),
        durationMs: Date.now() - started,
        requests: errAttempts.length,
        errorCode,
        hint: redactSecrets(String(hint)).slice(0, 300),
        note: redactSecrets([errorMessage(error), hint].filter(Boolean).join('；')).slice(0, 400),
      }
    }
  }

  async function status() {
    const pub = withProxyState(store.getPublicConfig())
    const reportsDir = store.resolveReportsDir()
    let reports = []
    try {
      if (fs.existsSync(reportsDir)) {
        for (const d of fs.readdirSync(reportsDir, { withFileTypes: true })) {
          if (!d.isDirectory()) continue
          const m = readJsonSafe(path.join(reportsDir, d.name, 'manifest.json'))
          if (m) reports.push({ runId: m.runId, generatedAt: m.generatedAt, target: m.target?.publicationNumber || m.target?.fileName || 'case', privacy: m.privacy?.mode, candidates: m.counts?.top, label: m.decision?.label, dir: path.join(reportsDir, d.name) })
        }
      }
    } catch {}
    reports.sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')))
    return { ok: true, version: PLUGIN_VERSION, ...pub, reports: reports.slice(0, 10), reportCount: reports.length, disclaimer: DISCLAIMER }
  }

  function parseOnly(req = {}) {
    return prepare({ ...req, privacy: req.privacy || 'auto', offline: req.offline === true }).then((p) => ({
      ok: true,
      parsed: p.parsed,
      cutoff: p.cutoff,
      privacy: p.decision,
      features: p.features,
      featuresSource: p.featuresSource,
      queries: p.queriesBundle,
      text: formatParseText({ parsed: p.parsed, cutoff: p.cutoff, privacy: p.decision, features: p.features, featuresSource: p.featuresSource, queries: p.queriesBundle }),
    }))
  }

  return { configStore: store, getConfig, parseOnly, review, search, get, expand, compare, report, config, status, testConnection, testProxy, dispose, dataDir: resolvedDataDir }
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function dedupeAudit(list) {
  const seen = new Set()
  const out = []
  for (const a of list || []) {
    const key = `${a.source}|${a.at}|${a.url}|${a.attempt}|${a.queryId || ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(a)
  }
  return out
}

function normalizeSourceList(input, cfgSources) {
  const all = SOURCE_NAMES.filter((n) => cfgSources[n] !== false)
  if (input === undefined || input === null) return all
  let arr = input
  if (typeof input === 'string') arr = input.split(/[,，\s]+/).filter(Boolean)
  if (!Array.isArray(arr)) throw new UserError('sources 必须是数组或逗号分隔字符串')
  const names = arr.map((s) => String(s).trim()).filter((s) => s && s !== 'auto')
  const out = []
  for (const n of names) {
    if (!SOURCE_NAMES.includes(n)) throw new UserError(`未知搜索源：${n}（可选 ${SOURCE_NAMES.join(' / ')}）`)
    out.push(n)
  }
  return out
}

function decidePrivacySafe(parsed, { requested, configMode, offline, allowOnline }) {
  return decidePrivacyImpl({ parsed, requested, configMode, offline, allowOnline })
}

function countryOfTarget(parsed) {
  const fromPub = countryOfPublication(parsed?.publicationNumber)
  if (fromPub) return fromPub
  const fromApp = String(parsed?.applicationNumber || '').toUpperCase().match(/^([A-Z]{2})/)
  return fromApp ? fromApp[1] : 'CN'
}

function mergeTargetDetail(parsed, detail) {
  if (!detail) return
  if (!parsed.title && detail.title) parsed.title = detail.title
  if (!parsed.abstract && detail.abstract) parsed.abstract = detail.abstract
  const dateSource = {}
  if (!parsed.publicationDate && detail.publicationDate) {
    parsed.publicationDate = detail.publicationDate
    dateSource.publicationDate = 'detail:' + (detail.source || 'googlePatents')
  }
  if (!parsed.priorityDate && detail.priorityDate) {
    parsed.priorityDate = detail.priorityDate
    dateSource.priorityDate = 'detail:' + (detail.source || 'googlePatents')
  }
  if (!parsed.applicationDate && detail.applicationDate) {
    parsed.applicationDate = detail.applicationDate
    dateSource.applicationDate = 'detail:' + (detail.source || 'googlePatents')
  }
  if (Object.keys(dateSource).length) parsed.dateSource = { ...(parsed.dateSource || {}), ...dateSource }
  if (!parsed.ipc?.length && detail.ipc?.length) parsed.ipc = detail.ipc
  if (!parsed.cpc?.length && detail.cpc?.length) parsed.cpc = detail.cpc
  if (!parsed.applicant && detail.applicant) {
    parsed.applicant = detail.applicant
    parsed.applicants = String(detail.applicant).split(/[;；]/).map((s) => s.trim()).filter(Boolean)
  }
  if ((!parsed.claims || !parsed.claims.length) && detail.claims?.length) {
    parsed.claims = detail.claims.map((c) => ({ no: c.no, text: c.text, independent: c.independent }))
    parsed.independentClaims = parsed.claims.filter((c) => c.independent)
    parsed.dependentClaims = parsed.claims.filter((c) => !c.independent)
    parsed.claimsText = parsed.claims.map((c) => `${c.no}. ${c.text}`).join('\n')
  }
  if (!parsed.description && detail.descriptionText) {
    parsed.description = detail.descriptionText
    parsed.descriptionChars = detail.descriptionText.length
  }
  parsed.targetDetailMerged = true
}

function seedOf(c) {
  return {
    publicationNumber: c.publicationNumber,
    title: c.title,
    applicant: c.applicant,
    publicationDate: c.publicationDate,
    priorityDate: c.priorityDate,
    applicationDate: c.applicationDate,
    ipc: c.ipc,
    cpc: c.cpc,
    familyId: c.familyId,
    snippet: c.snippet,
    url: c.url,
    source: c.source,
  }
}

export { seedOf }
