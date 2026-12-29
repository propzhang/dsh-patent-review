/**
 * Deterministic candidate filtering, family de-duplication, scoring, verbatim
 * evidence matching and X/Y/A draft advice. No network; no claim of novelty or
 * inventive step — only "candidate" labels for human review.
 */

import { normalizeDate, uniq, yearsBetween } from './util.js'
import { normalizePublicationNumber, splitBasePub } from './parse.js'

export const SOURCE_PRIORITY = {
  googlePatents: 1,
  epoOps: 1,
  uspto: 0.9,
  seed: 0.8,
  webSearch: 0.7,
  openAlex: 0.5,
  localCn: 0.4,
}

export function normalizeCandidate(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null
  const rawPub = raw.publicationNumber || raw.publication_number || raw.pubNo || ''
  let pub = normalizePublicationNumber(rawPub) || ''
  // Non-patent records keep their synthetic NPL:<id> identifier.
  if (!pub && typeof rawPub === 'string' && /^NPL:/.test(rawPub)) pub = rawPub
  const url = raw.url || (pub ? `https://patents.google.com/patent/${pub}/${pub.startsWith('CN') ? 'zh' : 'en'}` : '')
  return {
    publicationNumber: pub,
    recordId: raw.recordId || pub || raw.url || raw.title || '',
    isNpl: Boolean(raw.isNpl || raw.type === 'npl' || String(pub).startsWith('NPL:') || (!pub && raw.url)),
    title: String(raw.title || '').replace(/\s+/g, ' ').trim() || '(无标题)',
    applicant: String(raw.applicant || raw.assignee || '').trim(),
    publicationDate: normalizeDate(raw.publicationDate || raw.publication_date || raw.pubDate),
    priorityDate: normalizeDate(raw.priorityDate || raw.priority_date),
    applicationDate: normalizeDate(raw.applicationDate || raw.filingDate || raw.filing_date),
    ipc: uniq((Array.isArray(raw.ipc) ? raw.ipc : raw.ipc ? [raw.ipc] : []).map((x) => String(x).replace(/\s+/g, '').toUpperCase())),
    cpc: uniq((Array.isArray(raw.cpc) ? raw.cpc : raw.cpc ? [raw.cpc] : []).map((x) => String(x).replace(/\s+/g, '').toUpperCase())),
    familyId: raw.familyId || raw.family_id || undefined,
    familyLinks: Array.isArray(raw.familyLinks) ? raw.familyLinks.map(normalizePublicationNumber).filter(Boolean) : [],
    snippet: String(raw.snippet || raw.abstract || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    url,
    source: raw.source || defaults.source || 'seed',
    seed: Boolean(defaults.seed || raw.seed),
    publicationYear: Number.isFinite(Number(raw.publicationYear)) ? Number(raw.publicationYear) : undefined,
  }
}

function baseKey(c) {
  if (c.publicationNumber) return `pub:${splitBasePub(c.publicationNumber).base}`
  return `rec:${c.recordId || c.url || c.title}`
}

export function countryOfPublication(pub) {
  const m = String(pub || '').toUpperCase().match(/^([A-Z]{2})/)
  return m ? m[1] : ''
}

/**
 * Classify dates against cutoff and flag conflict applications.
 * - Prior art: publicationDate < cutoff (cutoff = earliest priority/application).
 * - Conflict application (抵触申请): same country as the target, candidate
 *   applicationDate < target applicationDate AND publicationDate >= target
 *   applicationDate. Uses the target's actual applicationDate, NOT cutoff.
 *   When applicationDate is not supplied, falls back to cutoff (flagged in
 *   dateContext.applicationDateSource).
 */
export function classifyCandidateDates(cand, cutoff, applicationDate, options = {}) {
  const pub = cand.publicationDate
  const app = cand.applicationDate
  const appRef = applicationDate || cutoff
  const targetCountry = String(options.country || 'CN').toUpperCase()
  const candCountry = countryOfPublication(cand.publicationNumber)
  const sameJurisdiction = Boolean(candCountry && candCountry === targetCountry)
  let dateStatus = 'unknown'
  if (pub) dateStatus = pub < cutoff ? 'before' : 'on_or_after'
  const conflictApplication = Boolean(pub && app && sameJurisdiction && app < appRef && pub >= appRef)
  const otherJurisdictionConflict = Boolean(pub && app && !sameJurisdiction && app < appRef && pub >= appRef && pub >= cutoff)
  const applicationDateUnknown = Boolean(pub && pub >= appRef && !app && sameJurisdiction && !cand.isNpl)
  const applicationBeforeCutoff = Boolean(app && app < appRef)
  return {
    ...cand,
    dateStatus,
    applicationDate: app,
    applicationReferenceDate: appRef,
    candidateCountry: candCountry,
    targetCountry,
    sameJurisdiction,
    conflictApplication,
    otherJurisdictionConflict,
    applicationDateUnknown,
    applicationBeforeCutoff,
    priorArtEligible: dateStatus === 'before' && !conflictApplication,
    firstPublicationDate: cand.publicationDate,
  }
}

function scoreCandidate(cand, ctx) {
  const { features, coreKeywords, primaryClass, cutoff } = ctx
  const hay = [cand.title, cand.snippet, cand.applicant, (cand.ipc || []).join(' '), (cand.cpc || []).join(' ')].join(' ').toLowerCase()
  const allKw = uniq((features || []).flatMap((f) => [...(f.keywords || []), ...((f.keywordsEn || []).map((k) => String(k).toLowerCase()))]))
  const kwHits = allKw.filter((k) => hay.includes(String(k).toLowerCase()))
  const featureRecall = allKw.length ? kwHits.length / allKw.length : 0
  const title = String(cand.title || '').toLowerCase()
  const coreHitsTitle = (coreKeywords || []).filter((k) => title.includes(String(k).toLowerCase()))
  const titleRecall = coreKeywords?.length ? coreHitsTitle.length / coreKeywords.length : 0
  const coreHitsHay = (coreKeywords || []).filter((k) => hay.includes(String(k).toLowerCase()))
  const coreRecall = coreKeywords?.length ? coreHitsHay.length / coreKeywords.length : 0

  // Classification: full main group (e.g. H01M4/62 -> H01M4) exact = 1; same subclass = 0.5.
  let classMatch = 0
  const targetClass = String(primaryClass || '').toUpperCase()
  const targetMain = targetClass.replace(/\/.*$/, '')
  const targetSub = targetMain.slice(0, 4)
  const candClasses = [...(cand.ipc || []), ...(cand.cpc || [])].map((c) => String(c).toUpperCase())
  if (targetClass && candClasses.length) {
    const mains = candClasses.map((c) => c.replace(/\/.*$/, ''))
    if (mains.some((m) => m === targetMain)) classMatch = 1
    else if (mains.some((m) => m.slice(0, 4) === targetSub)) classMatch = 0.5
  }
  const sourcePriority = SOURCE_PRIORITY[cand.source] ?? 0.6
  const diffYears = yearsBetween(cand.publicationDate, cutoff)
  const dateProximity = diffYears === null ? 0.5 : Math.max(0, 1 - Math.max(0, diffYears) / 20)
  const breakdown = {
    featureKeywordRecall: round(featureRecall * 40),
    titleKeywordRecall: round(titleRecall * 15),
    coreKeywordRecall: round(coreRecall * 10),
    classificationMatch: round(classMatch * 15),
    sourcePriority: round(sourcePriority * 10),
    dateProximity: round(dateProximity * 10),
  }
  const score = round(Object.values(breakdown).reduce((a, b) => a + b, 0))
  return { score, breakdown, matchedKeywords: kwHits.slice(0, 12) }
}

function round(n) {
  return Math.round(n * 100) / 100
}

/**
 * Filter, family-dedupe and rank candidates.
 * Returns { eligible, conflictApplications, undated, excluded, duplicates }.
 */
export function filterAndRank({ candidates, cutoff, applicationDate, country = 'CN', features = [], coreKeywords = [], primaryClass = '' }) {
  const appRef = applicationDate || cutoff
  const targetCountry = String(country || 'CN').toUpperCase()
  const classified = []
  const seenExact = new Set()
  for (const raw of candidates || []) {
    const c = normalizeCandidate(raw)
    if (!c) continue
    const key = `${c.publicationNumber || c.recordId}|${c.source}`
    if (seenExact.has(key)) continue
    seenExact.add(key)
    classified.push(classifyCandidateDates(c, cutoff, appRef, { country: targetCountry }))
  }

  // Union-find over base keys + family links / familyId.
  const parent = new Map()
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x)
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)
    let cur = x
    while (parent.get(cur) !== r) {
      const nxt = parent.get(cur)
      parent.set(cur, r)
      cur = nxt
    }
    return r
  }
  const union = (a, b) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  const allKeys = new Set()
  for (const c of classified) {
    const k = baseKey(c)
    allKeys.add(k)
    find(k)
  }
  const familyIdToBase = new Map()
  for (const c of classified) {
    const k = baseKey(c)
    if (c.familyId) {
      if (!familyIdToBase.has(c.familyId)) familyIdToBase.set(c.familyId, k)
      else union(familyIdToBase.get(c.familyId), k)
    }
    for (const link of c.familyLinks || []) {
      const lk = `pub:${splitBasePub(link).base}`
      if (allKeys.has(lk)) union(k, lk)
    }
  }
  const groups = new Map()
  for (const c of classified) {
    const root = find(baseKey(c))
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root).push(c)
  }

  const duplicates = []
  const keptAll = []
  for (const members of groups.values()) {
    if (members.length === 1) {
      keptAll.push(members[0])
      continue
    }
    const sorted = [...members].sort((a, b) => {
      // earliest known publication first; unknown dates last
      const ad = a.publicationDate || '9999-99-99'
      const bd = b.publicationDate || '9999-99-99'
      if (ad !== bd) return ad < bd ? -1 : 1
      const sp = (SOURCE_PRIORITY[b.source] ?? 0) - (SOURCE_PRIORITY[a.source] ?? 0)
      if (sp !== 0) return sp
      return String(a.publicationNumber || a.recordId).localeCompare(String(b.publicationNumber || b.recordId))
    })
    const kept = { ...sorted[0] }
    kept.mergedFrom = sorted.slice(1).map((m) => ({
      publicationNumber: m.publicationNumber,
      recordId: m.recordId,
      source: m.source,
      publicationDate: m.publicationDate,
      reason: 'same_family_or_base',
    }))
    keptAll.push(kept)
    for (const m of sorted.slice(1)) {
      duplicates.push({
        publicationNumber: m.publicationNumber,
        recordId: m.recordId,
        source: m.source,
        publicationDate: m.publicationDate,
        mergedInto: kept.publicationNumber || kept.recordId,
      })
    }
  }

  const scoreCtx = { features, coreKeywords, primaryClass, cutoff }
  const eligible = []
  const conflictApplications = []
  const conflictUnknown = []
  const undated = []
  const excluded = []
  for (const c of keptAll) {
    if (c.dateStatus === 'before' && !c.conflictApplication) {
      const scored = scoreCandidate(c, scoreCtx)
      eligible.push({ ...c, ...scored })
    } else if (c.conflictApplication) {
      conflictApplications.push({ ...c, score: null, note: `抵触申请候选：同国（${c.targetCountry}）申请日 ${c.applicationDate} < 本申请申请日 ${c.applicationReferenceDate} 且 公开日 ${c.publicationDate} ≥ 本申请申请日；不参与 X/Y 组合评价，单列供人工复核` })
    } else if (c.applicationDateUnknown && !c.isNpl) {
      conflictUnknown.push({ ...c, score: null, conflictStatus: 'unknown', note: `公开日 ${c.publicationDate} ≥ 本申请申请日 ${c.applicationReferenceDate} 但申请日缺失：无法判断是否构成抵触申请，标 unknown 单列，不冒充抵触申请也不并入现有技术` })
    } else if (c.dateStatus === 'unknown') {
      undated.push({ ...c, score: null, note: c.applicationDateUnknown ? '公开日未知、申请日未知：无法确认现有技术资格' : '公开日未知（或仅有年份）：不冒充合规现有技术，单列' })
    } else {
      excluded.push({
        publicationNumber: c.publicationNumber,
        recordId: c.recordId,
        title: c.title,
        source: c.source,
        publicationDate: c.publicationDate,
        applicationDate: c.applicationDate,
        reason: c.publicationDate === cutoff ? 'publication_on_cutoff_not_prior_art' : 'publication_on_or_after_cutoff',
        note: c.otherJurisdictionConflict
          ? `申请日在先、公开在后的${c.candidateCountry}文献（非${c.targetCountry}抵触申请）；按公开日≥cutoff排除，如涉及他国法域请人工另核`
          : undefined,
      })
    }
  }
  eligible.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const bd = b.publicationDate || ''
    const ad = a.publicationDate || ''
    if (bd !== ad) return bd.localeCompare(ad)
    return String(a.publicationNumber || a.recordId).localeCompare(String(b.publicationNumber || b.recordId))
  })
  return {
    eligible,
    conflictApplications,
    conflictUnknown,
    undated,
    excluded,
    duplicates,
    dateContext: {
      cutoff,
      applicationDate: appRef,
      applicationDateSource: applicationDate ? 'application' : 'cutoff_fallback',
      country: targetCountry,
    },
  }
}

// ───────────────────────── evidence matching ─────────────────────────

export function nfkc(value) {
  return String(value ?? '').normalize('NFKC')
}

export function normalizeForMatch(value) {
  return nfkc(value).replace(/\s+/g, ' ').trim().toLowerCase()
}

export function normalizeTight(value) {
  return nfkc(value).replace(/\s+/g, '').toLowerCase()
}

/**
 * Normalize text while keeping a per-output-char map back to the original
 * UTF-16 index, so a normalized match can be located in the original text.
 */
function normalizeWithMap(value, { lower = false, stripWhitespace = false } = {}) {
  const raw = String(value ?? '')
  let text = ''
  const map = []
  let pendingSpace = false
  let started = false
  for (let i = 0; i < raw.length; ) {
    const cp = raw.codePointAt(i)
    const ch = String.fromCodePoint(cp)
    const len = ch.length
    let norm = nfkc(ch)
    if (lower) norm = norm.toLowerCase()
    for (let j = 0; j < norm.length; j++) {
      const c = norm[j]
      if (/\s/.test(c)) {
        if (stripWhitespace) continue
        if (started) pendingSpace = true
        continue
      }
      if (pendingSpace) {
        text += ' '
        map.push({ start: i, end: i + len })
        pendingSpace = false
      }
      text += c
      map.push({ start: i, end: i + len })
      started = true
    }
    i += len
  }
  return { text, map }
}

function findNormalizedSpan(raw, feat, opts) {
  const a = normalizeWithMap(raw, opts)
  const b = normalizeWithMap(feat, opts)
  if (!b.text) return null
  const idx = a.text.indexOf(b.text)
  if (idx < 0) return null
  const first = a.map[idx]
  const last = a.map[idx + b.text.length - 1]
  if (!first || !last) return null
  return { start: first.start, end: last.end }
}

function matchIn(sectionText, featureText) {
  const raw = String(sectionText || '')
  const feat = String(featureText || '').trim()
  if (!raw || !feat) return null
  const exactIdx = raw.indexOf(feat)
  if (exactIdx >= 0) return { matchType: 'verbatim', grade: 'exact', start: exactIdx, end: exactIdx + feat.length }
  // Tolerated normalization: NFKC + whitespace collapsing, case-sensitive.
  const ws = findNormalizedSpan(raw, feat, { lower: false, stripWhitespace: false })
  if (ws) return { matchType: 'verbatim_normalized_whitespace', grade: 'normalized_whitespace', ...ws }
  // Loose normalization (case-insensitive or whitespace removed): flagged as
  // normalized-only evidence, NOT counted as verbatim for X/Y.
  const ci = findNormalizedSpan(raw, feat, { lower: true, stripWhitespace: false })
  if (ci) return { matchType: 'verbatim_normalized_case', grade: 'normalized_case', ...ci }
  const tight = findNormalizedSpan(raw, feat, { lower: true, stripWhitespace: true })
  if (tight) return { matchType: 'verbatim_normalized_whitespace_tight', grade: 'normalized_tight', ...tight }
  return null
}

/** Window centered on the matched span; always contains the full match. */
export function quoteWindow(sectionText, span, { maxLen = 600, minLen = 320, context = 120 } = {}) {
  const text = String(sectionText || '')
  if (text.length <= minLen) return { quote: text.trim(), truncated: false }
  const start = Math.max(0, Math.min(Number(span?.start) || 0, text.length))
  const end = Math.max(start, Math.min(Number(span?.end) || 0, text.length))
  const spanLen = end - start
  // Feature longer than maxLen: keep the whole matched feature (never cut it).
  if (spanLen >= maxLen) return { quote: text.slice(start, end), truncated: false, featureOnly: true }
  const pad = Math.max(0, Math.min(context, Math.floor((maxLen - spanLen) / 2)))
  let qStart = Math.max(0, start - pad)
  let qEnd = Math.min(text.length, end + pad)
  // Expand toward minLen while staying within maxLen.
  if (qEnd - qStart < minLen) {
    const need = Math.min(minLen, maxLen) - (qEnd - qStart)
    const leftRoom = qStart
    const rightRoom = text.length - qEnd
    const takeLeft = Math.min(leftRoom, Math.floor(need / 2))
    qStart -= takeLeft
    qEnd = Math.min(text.length, qEnd + Math.min(rightRoom, need - takeLeft))
    if (qEnd - qStart < Math.min(minLen, maxLen)) qStart = Math.max(0, qEnd - Math.min(minLen, maxLen))
  }
  return { quote: text.slice(qStart, qEnd).trim(), truncated: false }
}

/** Turn a candidate detail (from Google Patents HTML or a seed) into searchable sections. */
export function detailSections(detail) {
  if (!detail || typeof detail !== 'object') return []
  const sections = []
  const claims = Array.isArray(detail.claims) ? detail.claims : []
  for (const c of claims) {
    const text = typeof c === 'string' ? c : c?.text
    if (!text || String(text).trim().length < 3) continue
    const no = typeof c === 'object' ? c.no ?? c.num ?? c.number : undefined
    sections.push({ kind: 'claim', claimNo: no !== undefined ? String(no) : undefined, label: no !== undefined ? `权利要求${no}` : '权利要求', text: String(text).trim() })
  }
  let paragraphs = Array.isArray(detail.description) ? detail.description : []
  if (!paragraphs.length && detail.descriptionText) {
    paragraphs = String(detail.descriptionText)
      .split(/\n{2,}|\n(?=\s*\[?\d{4}\]?)/)
      .map((t, i) => ({ paraNo: `P${i + 1}`, text: t.replace(/\s+/g, ' ').trim() }))
      .filter((p) => p.text.length > 2)
  }
  for (const p of paragraphs) {
    const text = typeof p === 'string' ? p : p?.text
    if (!text || String(text).trim().length < 3) continue
    const no = typeof p === 'object' ? p.paraNo ?? p.no : undefined
    sections.push({ kind: 'description', paraNo: no !== undefined ? String(no) : undefined, label: no ? `说明书${no}` : '说明书', text: String(text).trim() })
  }
  if (detail.abstract && String(detail.abstract).trim().length >= 3) {
    sections.push({ kind: 'abstract', label: '摘要', text: String(detail.abstract).trim() })
  }
  if (!sections.length && detail.fullText) {
    sections.push({ kind: 'fulltext', label: '全文', text: String(detail.fullText).trim() })
  }
  if (!sections.length && detail.claimsText) {
    sections.push({ kind: 'claim', label: '权利要求', text: String(detail.claimsText).trim() })
  }
  return sections
}

/** Evaluate one feature against candidate sections. Verbatim hit > keyword partial > miss. */
export function matchFeature(feature, sections, { url, fetchedAt, minKeywordHits = 2, minKeywordCoverage = 0.5 } = {}) {
  const emptyDetail = { matched: 0, total: 0, coverage: 0, pool: 'none', matchedKeywords: [], missingKeywords: [] }
  const base = {
    featureId: feature.id,
    featureText: feature.text,
    status: 'miss',
    evidence: [],
    keywordCoverage: 0,
    matchedKeywords: [],
    missingKeywords: [],
    keywordDetail: emptyDetail,
  }
  if (!sections || sections.length === 0) {
    return { ...base, status: 'unverified', reason: 'candidate_detail_unavailable' }
  }
  const featureText = feature.text

  // 1) Verbatim / whitespace-normalized substring hits (strong) and
  //    case/whitespace-tight normalized matches (loose, flagged only).
  const strong = []
  const loose = []
  const order = { claim: 0, description: 1, abstract: 2, fulltext: 3 }
  const sorted = [...sections].sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9))
  for (const sec of sorted) {
    const m = matchIn(sec.text, featureText)
    if (m) {
      const q = quoteWindow(sec.text, m)
      const isStrong = m.grade === 'exact' || m.grade === 'normalized_whitespace'
      const ev = {
        kind: isStrong ? 'verbatim' : 'normalized',
        matchType: m.matchType,
        grade: m.grade,
        exactSubstring: m.grade === 'exact',
        normalized: m.grade !== 'exact',
        container: sec.kind,
        claimNo: sec.claimNo,
        paraNo: sec.paraNo,
        label: sec.label,
        quote: q.quote,
        quoteTruncated: Boolean(q.truncated),
        matchedSpan: { start: m.start, end: m.end },
        url: url || undefined,
        fetchedAt,
      }
      if (isStrong) strong.push(ev)
      else loose.push({ ...ev, note: '仅大小写/去空白归一化后一致，非严格逐字命中；不计入 X/Y，需人工核对原文' })
    }
  }
  // Keyword coverage (transparency + partial clue only). Chinese keywords and
  // English keywords are SEPARATE pools: a Chinese section is scored against
  // feature.keywords only, an English section against feature.keywordsEn only
  // (falling back to the sole non-empty pool when the other side is empty).
  // The two pools are never merged into one denominator.
  let best = null
  for (const sec of sorted) {
    const hay = nfkc(sec.text).toLowerCase()
    const lang = sectionLanguage(sec.text)
    const poolSel = selectKeywordPool(feature, lang)
    const pool = poolSel.keywords
    const matched = pool.filter((k) => hay.includes(nfkc(k).toLowerCase()))
    const missing = pool.filter((k) => !matched.includes(k))
    const coverage = pool.length ? matched.length / pool.length : 0
    const detail = {
      matched: matched.length,
      total: pool.length,
      coverage: round(coverage),
      pool: poolSel.name,
      matchedKeywords: matched,
      missingKeywords: missing,
    }
    const cand = {
      hits: matched.length,
      coverage,
      section: sec,
      matched,
      quote: matched.length ? keywordQuote(sec.text, matched) : '',
      detail,
      language: lang,
    }
    if (!best || cand.hits > best.hits || (cand.hits === best.hits && cand.coverage > best.coverage)) {
      best = cand
    }
  }
  const kwFields = {
    keywordCoverage: round(best.coverage),
    matchedKeywords: best.matched,
    missingKeywords: best.detail.missingKeywords,
    keywordDetail: best.detail,
    keywordSection: { kind: best.section.kind, claimNo: best.section.claimNo, paraNo: best.section.paraNo, label: best.section.label },
    keywordLanguage: best.language,
  }
  if (strong.length) {
    return {
      ...base,
      status: 'hit',
      evidence: strong.slice(0, 3),
      ...kwFields,
    }
  }
  if (loose.length) {
    return {
      ...base,
      status: 'partial',
      normalizedOnly: true,
      evidence: loose.slice(0, 3),
      ...kwFields,
    }
  }
  if (best.hits >= minKeywordHits && best.coverage >= minKeywordCoverage && best.section) {
    return {
      ...base,
      status: 'partial',
      evidence: [
        {
          kind: 'keyword',
          matchType: 'keyword_overlap',
          container: best.section.kind,
          claimNo: best.section.claimNo,
          paraNo: best.section.paraNo,
          label: best.section.label,
          quote: best.quote,
          matchedKeywords: best.matched,
          missingKeywords: best.detail.missingKeywords,
          keywordPool: best.detail.pool,
          keywordCoverage: round(best.coverage),
          note: '未逐字命中整项特征；仅关键词部分重合，不构成该特征已被公开的结论',
          url: url || undefined,
          fetchedAt,
        },
      ],
      ...kwFields,
    }
  }
  return { ...base, status: 'miss', ...kwFields }
}

/** Candidate/section language: CJK-dominant => 'zh', Latin-dominant/ASCII-only => 'en'. */
export function sectionLanguage(text) {
  const s = String(text || '')
  const cjk = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length
  if (cjk === 0) return 'en'
  const latin = (s.match(/[A-Za-z]/g) || []).length
  if (latin === 0) return 'zh'
  return cjk >= latin / 3 ? 'zh' : 'en'
}

/** Pick the keyword pool for a language; fall back to the only non-empty pool. */
export function selectKeywordPool(feature, language) {
  const zh = uniq((feature?.keywords || []).map((k) => String(k).trim()).filter(Boolean))
  const en = uniq((feature?.keywordsEn || []).map((k) => String(k).trim()).filter(Boolean))
  if (language === 'en') {
    if (en.length) return { name: 'en', keywords: en }
    if (zh.length) return { name: 'zh', keywords: zh }
    return { name: 'none', keywords: [] }
  }
  if (zh.length) return { name: 'zh', keywords: zh }
  if (en.length) return { name: 'en', keywords: en }
  return { name: 'none', keywords: [] }
}

function keywordQuote(sectionText, matched) {
  const text = String(sectionText || '').trim()
  const lower = text.toLowerCase()
  const sentences = text.split(/(?<=[。；;！？!?\n])/).map((s) => s.trim()).filter(Boolean)
  let bestSentence = ''
  let bestHits = -1
  for (const s of sentences) {
    const sl = s.toLowerCase()
    const n = matched.filter((k) => sl.includes(String(k).toLowerCase())).length
    if (n > bestHits || (n === bestHits && s.length < bestSentence.length)) {
      bestHits = n
      bestSentence = s
    }
  }
  if (bestSentence) {
    if (bestSentence.length <= 360) return bestSentence
    const hits = matched.map((k) => bestSentence.toLowerCase().indexOf(String(k).toLowerCase())).filter((i) => i >= 0).sort((a, b) => a - b)
    const idx = hits[0] ?? 0
    const start = Math.max(0, idx - 140)
    return bestSentence.slice(start, start + 360).trim()
  }
  const idx = matched.map((k) => lower.indexOf(String(k).toLowerCase())).filter((i) => i >= 0).sort((a, b) => a - b)[0]
  if (idx !== undefined) return text.slice(Math.max(0, idx - 80), Math.max(0, idx - 80) + 320).trim()
  return text.slice(0, 300)
}

/** Evaluate all features against one candidate detail. */
export function evaluateCandidate({ candidate, detail, features, url, fetchedAt, minKeywordHits, minKeywordCoverage }) {
  const sections = detailSections(detail)
  const hasDetail = Boolean(detail && sections.length)
  const perFeature = features.map((f) => {
    if (!hasDetail) {
      return {
        featureId: f.id,
        featureText: f.text,
        status: 'unverified',
        evidence: [],
        keywordCoverage: 0,
        matchedKeywords: [],
        missingKeywords: [],
        keywordDetail: { matched: 0, total: 0, coverage: 0, pool: 'none', matchedKeywords: [], missingKeywords: [] },
        reason: detail?.fetchStatus === 'fetch_error' ? detail.error || 'fetch_error' : 'detail_unavailable',
      }
    }
    return matchFeature(f, sections, { url: url || candidate?.url, fetchedAt: fetchedAt || detail?.fetchedAt, minKeywordHits, minKeywordCoverage })
  })
  const hits = perFeature.filter((x) => x.status === 'hit').length
  const exactHits = perFeature.filter((x) => x.status === 'hit' && x.evidence.some((e) => e.grade === 'exact')).length
  const partials = perFeature.filter((x) => x.status === 'partial').length
  const keywordPartials = perFeature.filter((x) => x.status === 'partial' && (x.evidence || []).some((e) => e.kind === 'keyword')).length
  const normalizedOnly = perFeature.filter((x) => x.status === 'partial' && x.evidence.some((e) => e.kind === 'normalized')).length
  const misses = perFeature.filter((x) => x.status === 'miss').length
  const unverified = perFeature.filter((x) => x.status === 'unverified').length
  const compared = perFeature.filter((x) => x.status !== 'unverified')
  const comparedCount = compared.length
  const verbatimMisses = compared.filter((x) => x.status !== 'hit').length
  const keywordCoverageMax = compared.length ? round(Math.max(...compared.map((x) => x.keywordCoverage || 0))) : 0
  const keywordCoverageAvg = compared.length ? round(compared.reduce((a, x) => a + (x.keywordCoverage || 0), 0) / compared.length) : 0
  const maxFeature = compared.reduce((best, x) => (!best || (x.keywordCoverage || 0) > (best.keywordCoverage || 0) ? x : best), null)
  const n = features.length || 1
  const origin = detail?.origin || (detail?.source === 'seed' || candidate?.seed ? 'seed' : undefined)
  const fetchReason = !hasDetail ? detail?.error || detail?.fetchStatus || undefined : undefined
  return {
    publicationNumber: candidate?.publicationNumber || '',
    recordId: candidate?.recordId,
    title: candidate?.title,
    source: candidate?.source,
    origin,
    detailOrigin: origin,
    fetchedAtProvided: Boolean(fetchedAt || detail?.fetchedAt),
    detailAvailable: hasDetail,
    fetchReason,
    detailUrl: url || candidate?.url,
    fetchedAt: fetchedAt || detail?.fetchedAt,
    sections: sections.map((s) => ({ kind: s.kind, claimNo: s.claimNo, paraNo: s.paraNo, label: s.label, chars: s.text.length })),
    claimsAnalyzed: sections.filter((s) => s.kind === 'claim').length,
    descriptionParagraphs: sections.filter((s) => s.kind === 'description').length,
    features: perFeature,
    summary: {
      total: features.length,
      hits,
      exactHits,
      normalizedHits: hits - exactHits,
      partials,
      normalizedOnly,
      keywordPartials,
      misses,
      verbatimMisses,
      unverified,
      comparedCount,
      coverage: round((hits + 0.5 * partials) / n),
      hitCoverage: round(hits / n),
      verbatimCoverage: round(hits / n),
      keywordCoverageMax,
      keywordCoverageAvg,
      keywordCoverageMaxFeatureId: maxFeature?.featureId || null,
      fullCoverage: features.length > 0 && hits === features.length,
    },
  }
}

/**
 * X/Y/A draft labels.
 *  X: one candidate hits every feature verbatim.
 *  Y: a primary candidate hits at least one core feature (F1/F2 by default),
 *     hits >= 50% of features verbatim (partial/keyword/normalized-only do
 *     NOT count toward the threshold), and every
 *     feature it does not hit is hit verbatim by at least one other candidate.
 *  A: background / closest prior-art candidate only, needs manual assessment.
 */
export function buildAdvice({ features, matrix }) {
  const n = features.length
  const usable = (matrix || []).filter((m) => m.detailAvailable)
  const all = matrix || []
  const unverifiedCount = all.length - usable.length
  const xCandidates = usable.filter((m) => m.summary.fullCoverage).map((m) => m.publicationNumber || m.recordId)
  const yCandidates = []
  const xSet = new Set(xCandidates)
  // Features without an explicit `core` flag fall back to the first two (F1/F2).
  const coreIds = new Set(
    features.filter((f, i) => (typeof f.core === 'boolean' ? f.core : i < Math.min(2, features.length))).map((f) => f.id),
  )
  for (const m of usable) {
    if (m.summary.hits < 1) continue
    if (xSet.has(m.publicationNumber || m.recordId)) continue
    // Tightened: only verbatim hits (incl. NFKC/whitespace normalization) count
    // toward the 50% threshold; keyword partials are shown but not counted.
    const hitCoverage = n ? m.summary.hits / n : 0
    if (hitCoverage < 0.5) continue
    const coreHits = m.features.filter((f) => coreIds.has(f.featureId) && f.status === 'hit').length
    if (coreHits === 0) continue
    const missing = m.features.filter((f) => f.status !== 'hit')
    if (!missing.length) continue
    const complements = []
    let possible = true
    for (const f of missing) {
      const helpers = usable
        .filter((o) => o !== m && o.features.find((x) => x.featureId === f.featureId)?.status === 'hit')
        .map((o) => o.publicationNumber || o.recordId)
      if (!helpers.length) {
        possible = false
        break
      }
      const ft = features.find((x) => x.id === f.featureId)
      complements.push({ featureId: f.featureId, featureText: ft?.text || f.featureText, candidates: helpers })
    }
    if (possible && complements.length) {
      yCandidates.push({
        primary: m.publicationNumber || m.recordId,
        primaryCoverage: round(hitCoverage),
        weightedCoverage: m.summary.coverage,
        hits: m.summary.hits,
        partials: m.summary.partials,
        partialFeatures: m.features.filter((f) => f.status === 'partial').map((f) => f.featureId),
        complements,
        note: 'Y 候选（需组合）：主候选逐字命中（含 NFKC/空白归一化）≥50% 且覆盖核心特征，未逐字命中的特征（含关键词部分命中项）由其他候选逐字补缺；结合启示与是否可组合需人工判断。',
      })
    }
  }
  const xYPrimary = new Set(yCandidates.map((y) => y.primary))
  const yComplement = new Set(yCandidates.flatMap((y) => y.complements.flatMap((c) => c.candidates)))
  const aCandidates = usable
    .filter((m) => !xSet.has(m.publicationNumber || m.recordId) && !xYPrimary.has(m.publicationNumber || m.recordId))
    // Legal-conservative: A requires at least one VERBATIM (incl. NFKC/whitespace)
    // hit or hitCoverage >= 0.3. Weighted `coverage` (which includes keyword
    // partials) is deliberately NOT used, so keyword partials alone can never
    // trigger an A/D2 label.
    .filter((m) => m.summary.hits >= 1 || (Number(m.summary.hitCoverage) || 0) >= 0.3)
    .map((m) => m.publicationNumber || m.recordId)
  const labels = {}
  for (const m of matrix || []) {
    const id = m.publicationNumber || m.recordId
    if (!m.detailAvailable) labels[id] = '未核验'
    else if (xSet.has(id)) labels[id] = 'X'
    else if (xYPrimary.has(id)) labels[id] = 'Y'
    else if (yComplement.has(id)) labels[id] = 'A（补缺）'
    else if (aCandidates.includes(id)) labels[id] = 'A'
    else labels[id] = '—'
  }
  let label = 'none'
  if (xCandidates.length) label = 'X'
  else if (yCandidates.length) label = 'Y'
  else if (aCandidates.length) label = 'A'
  const totalFeatures = n
  const summaryParts = []
  const maxKeywordOf = (m) => {
    if (Number.isFinite(Number(m.summary?.keywordCoverageMax))) return Number(m.summary.keywordCoverageMax)
    const vals = (m.features || []).filter((f) => f.status !== 'unverified').map((f) => Number(f.keywordCoverage) || 0)
    return vals.length ? Math.max(...vals) : 0
  }
  const maxKwOverall = usable.length ? round(Math.max(...usable.map(maxKeywordOf))) : 0
  const verbatimHitCandidates = usable.filter((m) => (m.summary?.hits || 0) >= 1).length
  const totalVerbatimHits = usable.reduce((a, m) => a + (Number(m.summary?.hits) || 0), 0)
  const statsLine = usable.length
    ? `已对照 ${usable.length} 篇全文（${verbatimHitCandidates === 0 ? '0 逐字命中' : `${verbatimHitCandidates} 篇有逐字命中（共 ${totalVerbatimHits} 项）`}，最高关键词线索覆盖 ${Math.round(maxKwOverall * 100)}%）`
    : '未取到任何可对照全文'
  const unverifiedLine = `未取到原文/未做详情对照 ${unverifiedCount} 篇（未核验，不表示不存在）`
  if (xCandidates.length) summaryParts.push(`单篇覆盖全部 ${totalFeatures} 项特征的 X 候选：${xCandidates.join('、')}`)
  if (yCandidates.length) summaryParts.push(`可组合的 Y 候选：${yCandidates.map((y) => `${y.primary}（覆盖 ${y.hits}/${totalFeatures} 特征）`).join('、')}`)
  if (!xCandidates.length && !yCandidates.length) {
    if (aCandidates.length) {
      summaryParts.push(`未形成 X/Y 候选，仅 A 类背景候选：${aCandidates.join('、')}；${statsLine}；${unverifiedLine}`)
    } else {
      summaryParts.push(`未形成 X/Y/A 候选${usable.length ? '' : '（证据不足）'}：${statsLine}；${unverifiedLine}`)
    }
  } else {
    summaryParts.push(`${statsLine}；${unverifiedLine}`)
  }
  return {
    label,
    xCandidates,
    yCandidates,
    aCandidates,
    candidateLabels: labels,
    featuresTotal: totalFeatures,
    summary: summaryParts.join('；'),
    comparedCount: usable.length,
    unverifiedCount,
    note: 'X/Y/A 仅为审查辅助草稿标签：X=单篇逐字覆盖全部特征（逐字或 NFKC/空白归一化；仅大小写/去空白归一化一致者不计入）；Y=主候选逐字命中 ≥50% 且覆盖核心特征、其余特征由其他候选逐字补缺（关键词部分命中不计入 50%）；A=仅背景/需人工评估。不构成新颖性/创造性法律结论。',
  }
}

/**
 * Detail acquisition tier for a candidate (pure; no network).
 *  tier 0: usable full text already available from seed (claims/descriptionText/fullText), zero outbound — always first.
 *  tier 1: has a publication number and googlePatents is enabled (can be fetched online).
 *  tier 2: no publication number / NPL / googlePatents disabled — not fetchable.
 * The lead uses this to order detail selection (tier first, then score) so
 * seed full texts never lose detail slots to high-score-but-unfetchable rows.
 */
export function detailTierOf(candidate, { googlePatentsEnabled = true, seedDetail } = {}) {
  if (!candidate || typeof candidate !== 'object') return 2
  const pub = String(candidate.publicationNumber || '').trim()
  const isNpl = Boolean(candidate.isNpl || /^(NPL|WEB):/i.test(String(candidate.recordId || pub))) || !pub
  const hasFullText = (src) => {
    if (!src || typeof src !== 'object') return false
    const claims = Array.isArray(src.claims) ? src.claims : []
    const hasClaims = claims.some((c) => String((typeof c === 'string' ? c : c?.text) || '').trim().length >= 3) || String(src.claimsText || '').trim().length >= 3
    const hasDesc = (Array.isArray(src.description) && src.description.some((p) => String((typeof p === 'string' ? p : p?.text) || '').trim().length >= 3)) || String(src.descriptionText || '').trim().length >= 3
    const hasFull = String(src.fullText || '').trim().length >= 3
    return hasClaims || hasDesc || hasFull
  }
  if (hasFullText(seedDetail) || hasFullText(candidate)) return 0
  if (isNpl) return 2
  return googlePatentsEnabled ? 1 : 2
}

export function aggregateSourceStatus(sourceStatuses) {
  const entries = Object.entries(sourceStatuses || {})
  return entries.map(([name, s]) => ({ source: name, ...s }))
}
