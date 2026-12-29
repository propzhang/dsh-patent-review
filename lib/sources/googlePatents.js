/**
 * Google Patents adapter (unofficial public web endpoints, no API key).
 * Low-frequency, rate-limited, cached, bounded retry with backoff.
 * Search:  GET {base}/xhr/query?url=<q=...&num=N&language=...>&exp=
 * Detail:  GET {base}/patent/<pub>/<zh|en>
 */

import { createRateLimiter, fetchText, HttpError, looksLikeAntiBot } from '../http.js'
import { parseGooglePatentHtml } from '../html.js'
import { normalizePublicationNumber } from '../parse.js'
import { errorMessage, nowIso, sleep } from '../util.js'

const DEFAULT_BASE = 'https://patents.google.com'
const DETAIL_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_BLOCK_COOLDOWN_MS = 5 * 60 * 1000

function familyIdOf(p) {
  if (!p || typeof p !== 'object') return undefined
  const direct = p.family_id || p.familyId || p.familyIdStr
  if (direct) return String(direct)
  const fm = p.family_metadata
  if (typeof fm === 'string' && fm.trim()) return fm.trim()
  if (Array.isArray(fm)) {
    for (const x of fm) {
      const v = x?.family_id || x?.familyId || x?.id
      if (v) return String(v)
    }
  } else if (fm && typeof fm === 'object') {
    const v = fm.family_id || fm.familyId || fm.id
    if (v) return String(v)
  }
  return undefined
}

function headersFor() {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    Accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  }
}

function htmlInline(value) {
  return String(value ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function listOf(value) {
  if (!value) return []
  if (Array.isArray(value)) return value.map((v) => htmlInline(v)).filter(Boolean)
  return [htmlInline(value)].filter(Boolean)
}

/** Parse the JSON returned by Google Patents' internal /xhr/query endpoint. */
export function parseGoogleXhr(payload) {
  const root = payload && typeof payload === 'object' ? (payload.results || payload) : {}
  let total
  const rawTotal = root.total_num_results ?? root.totalNumResults ?? root.total ?? payload?.total_num_results
  if (rawTotal !== undefined && Number.isFinite(Number(rawTotal))) total = Number(rawTotal)
  const clusters = Array.isArray(root.cluster) ? root.cluster : Array.isArray(root.clusters) ? root.clusters : []
  const items = []
  const seen = new Set()
  const add = (p) => {
    if (!p || typeof p !== 'object') return
    const pub = normalizePublicationNumber(p.publication_number || p.publicationNumber || p.pub_no || p.publication)
    if (!pub || seen.has(pub)) return
    seen.add(pub)
    const pubDate = p.publication_date || p.publicationDate || p.grant_date || p.grantDate
    items.push({
      publicationNumber: pub,
      title: htmlInline(p.title),
      applicant: listOf(p.assignee || p.assignees || p.applicant).join('；'),
      publicationDate: pubDate ? String(pubDate).slice(0, 10) : undefined,
      priorityDate: p.priority_date || p.priorityDate || undefined,
      applicationDate: p.filing_date || p.filingDate || p.application_date || undefined,
      ipc: listOf(p.ipc || p.ipc_codes || p.ipcCodes),
      cpc: listOf(p.cpc || p.cpc_codes || p.cpcCodes),
      familyId: familyIdOf(p),
      snippet: htmlInline(p.snippet || p.abstract || ''),
      inventor: listOf(p.inventor || p.inventors).join('；'),
      url: `https://patents.google.com/patent/${pub}/${pub.startsWith('CN') ? 'zh' : 'en'}`,
      source: 'googlePatents',
    })
  }
  for (const c of clusters) {
    const results = c?.result || (Array.isArray(c) ? c : [])
    for (const r of results) {
      add(r?.patent || r)
    }
  }
  if (items.length === 0 && Array.isArray(root.results)) {
    for (const r of root.results) add(r?.patent || r)
  }
  return { items, total }
}

export function createGooglePatents({ config, cache, fetchImpl, endpoints, log = () => {} }) {
  const base = String(endpoints?.googlePatents?.base || DEFAULT_BASE).replace(/\/+$/, '')
  const rateLimitMs = Number(config.rateLimitMs ?? 1200)
  const limiter = createRateLimiter(rateLimitMs)
  const ttlMs = Number(config.cacheTtlMs ?? 24 * 3600 * 1000)
  const blockCooldownMs = Number(config.googleBlockCooldownMs ?? DEFAULT_BLOCK_COOLDOWN_MS)
  // Per-source circuit breaker: set when Google answers with an anti-automation
  // page. Not permanent — after a short cooldown the source is tried again.
  let blocked = null

  function blockedError() {
    const err = new Error('Google Patents 503 反自动化，已熔断：本次运行不再对该源发起请求；建议改用官方 web_search/OpenAlex 并以 seed_hits 传入，或稍后重试')
    err.code = 'PROVIDER_BLOCKED'
    err.blocked = true
    err.antiBot = true
    err.source = 'googlePatents'
    err.attempts = []
    err.note = 'Google Patents 503 反自动化，已熔断；建议改用官方 web_search/OpenAlex（以 seed_hits 传入），或稍后重试'
    return err
  }

  function ensureNotBlocked() {
    if (blocked && Date.now() < blocked.until) throw blockedError()
    if (blocked && Date.now() >= blocked.until) blocked = null
  }

  function trip(error) {
    if (!error || typeof error !== 'object') return error
    if (error.antiBot || error.code === 'HTTP_503_ANTIBOT') {
      const note = 'Google Patents 503 反自动化，已熔断；建议改用官方 web_search/OpenAlex（以 seed_hits 传入），或稍后重试'
      blocked = { until: Date.now() + blockCooldownMs, at: nowIso(), note }
      if (!error.note) error.note = note
      if (!error.blocked) error.blocked = true
    }
    return error
  }

  async function search(q, { language = 'zh', num = 10, offline = false, refresh = false, signal } = {}) {
    const query = String(q || '').trim()
    if (!query) throw new HttpError(400, 'Google Patents 检索需要非空 query')
    const count = Math.max(1, Math.min(50, Number(num) || 10))
    const lang = language === 'en' ? 'ENGLISH' : 'CHINESE'
    const key = `search:v1:${language}:${count}:${query}`
    const url = `${base}/xhr/query?url=${encodeURIComponent(`q=${encodeURIComponent(query)}&num=${count}&language=${lang}`)}&exp=`
    if (!refresh || offline) {
      const hit = cache.get('googlePatents', key, { ttlMs, allowStale: offline })
      if (hit) {
        return { ...hit.value, items: hit.value.items || [], cached: true, stale: hit.stale, url, offline }
      }
    }
    if (offline) return { items: [], total: 0, cached: false, offlineMiss: true, url, fetchedAt: nowIso(), offline: true }
    ensureNotBlocked()
    const attempts = []
    let res
    try {
      res = await limiter(() =>
        fetchText(fetchImpl, url, {
          headers: headersFor(),
          timeoutMs: Number(config.timeoutMs ?? 20000),
          retries: 2,
          retryBaseMs: Number(config.retryBaseMs ?? 600),
          signal,
          onAttempt: (a) => attempts.push(a),
          label: 'Google Patents 检索',
        }),
      )
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attempts = (error.attempts || attempts).map((a) => ({ ...a, source: 'googlePatents', queryHash: key }))
      }
      throw trip(error)
    }
    if (looksLikeAntiBot(res.text)) {
      const err = new HttpError(503, 'Google Patents 检索 返回反自动化校验页（HTTP 200 HTML）', { url, body: res.text, antiBot: true, attempts })
      err.attempts = attempts.map((a) => ({ ...a, source: 'googlePatents', queryHash: key }))
      throw trip(err)
    }
    let payload
    try {
      payload = JSON.parse(res.text)
    } catch {
      throw new HttpError(res.status, 'Google Patents 返回非 JSON（可能被限流、要求验证或页面改版）', {
        url,
        body: res.text,
        attempts: attempts.map((a) => ({ ...a, source: 'googlePatents', queryHash: key })),
      })
    }
    const parsed = parseGoogleXhr(payload)
    const value = { items: parsed.items, total: parsed.total, url, fetchedAt: nowIso() }
    cache.set('googlePatents', key, value, { ttlMs })
    blocked = null
    return { ...value, cached: false, attempts: attempts.map((a) => ({ ...a, source: 'googlePatents', queryHash: key })) }
  }

  async function get(pubNo, { offline = false, refresh = false, signal, language } = {}) {
    const pub = normalizePublicationNumber(pubNo)
    if (!pub) throw new HttpError(400, `公开号格式无法识别：${pubNo}`)
    const lang = language || (pub.startsWith('CN') ? 'zh' : 'en')
    const key = `detail:v2:${pub}:${lang}`
    const url = `${base}/patent/${pub}/${lang}`
    if (!refresh || offline) {
      const hit = cache.get('googlePatents', key, { ttlMs: Math.max(ttlMs, DETAIL_TTL_MS), allowStale: offline })
      if (hit) return { ...hit.value, cached: true, stale: hit.stale, offline }
    }
    if (offline) {
      const err = new Error(`离线/strict 本地缓存未命中：${pub} 详情未缓存（未外呼）`)
      err.code = 'CACHE_MISS'
      throw err
    }
    ensureNotBlocked()
    const attempts = []
    let res
    try {
      res = await limiter(() =>
        fetchText(fetchImpl, url, {
          headers: headersFor(),
          timeoutMs: Number(config.timeoutMs ?? 20000),
          retries: 2,
          retryBaseMs: Number(config.retryBaseMs ?? 600),
          signal,
          onAttempt: (a) => attempts.push(a),
          label: 'Google Patents 详情',
        }),
      )
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attempts = (error.attempts || attempts).map((a) => ({ ...a, source: 'googlePatents', queryHash: key }))
      }
      throw trip(error)
    }
    if (looksLikeAntiBot(res.text)) {
      const err = new HttpError(503, 'Google Patents 详情 返回反自动化校验页（HTTP 200 HTML）', { url, body: res.text, antiBot: true, attempts })
      err.attempts = attempts.map((a) => ({ ...a, source: 'googlePatents', queryHash: key }))
      throw trip(err)
    }
    const detail = parseGooglePatentHtml(res.text, { publicationNumber: pub, url, fetchedAt: nowIso() })
    if (!detail.fullText) {
      detail.fetchStatus = 'fetch_error'
      detail.error = '页面未解析到权要/说明书/摘要文本（可能被要求验证、页面改版或该文献暂无全文）'
    }
    const value = { detail }
    // Only cache usable pages; a challenge/empty page should not poison the cache for 7 days.
    if (detail.fullText) cache.set('googlePatents', key, value, { ttlMs: Math.max(ttlMs, DETAIL_TTL_MS) })
    blocked = null
    return { detail, cached: false, attempts: attempts.map((a) => ({ ...a, source: 'googlePatents', queryHash: key })), url }
  }

  async function expand(pubNo, via = 'family', { max = 20, offline = false, refresh = false, signal } = {}) {
    const r = await get(pubNo, { offline, refresh, signal })
    const map = { family: 'family', cited: 'cited', citing: 'citedBy', similar: 'similar' }
    if (!map[via]) throw new HttpError(400, `未知 via：${via}（可选 family|cited|citing|similar）`)
    const list = r.detail[map[via]] || []
    return {
      publicationNumber: normalizePublicationNumber(pubNo),
      via,
      items: list.slice(0, Math.max(1, Math.min(100, Number(max) || 20))),
      total: list.length,
      url: r.detail.url,
      fetchedAt: r.detail.fetchedAt,
      cached: Boolean(r.cached),
      attempts: r.attempts || [],
    }
  }

  return { id: 'googlePatents', search, get, expand, base }
}

/** Small helper shared by smoke scripts. */
export async function retryDelay(ms) {
  await sleep(ms)
}

export function describeError(error) {
  return errorMessage(error)
}
