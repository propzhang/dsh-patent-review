/**
 * EPO Open Patent Services (OPS) adapter. Disabled by default; requires
 * EPO_OPS_KEY/EPO_OPS_SECRET (or settings credentials). Without credentials it
 * throws NotConfiguredError, which the service reports as `not_configured`.
 * Best-effort parser for OPS published-data search JSON.
 */

import { fetchText, NotConfiguredError, HttpError } from '../http.js'
import { normalizeDate, nowIso } from '../util.js'
import { normalizePublicationNumber, cleanCode } from '../parse.js'

const DEFAULT_BASE = 'https://ops.epo.org/3.2/rest-services'
const DEFAULT_AUTH = 'https://ops.epo.org/3.2/auth/accesstoken'

function arr(v) {
  if (v === undefined || v === null) return []
  return Array.isArray(v) ? v : [v]
}

function findKey(obj, local) {
  if (!obj || typeof obj !== 'object') return undefined
  if (obj[local] !== undefined) return obj[local]
  for (const k of Object.keys(obj)) {
    if (k === `ops:${local}` || k.endsWith(`:${local}`)) return obj[k]
  }
  return undefined
}

function textOf(v) {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string' || typeof v === 'number') return String(v)
  if (Array.isArray(v)) return textOf(v[0])
  if (typeof v === 'object') {
    if (typeof v.$ === 'string') return v.$
    if (typeof v['#text'] === 'string') return v['#text']
    if (typeof v.text === 'string') return v.text
  }
  return ''
}

function collectDates(node, out = [], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 7) return out
  for (const [k, v] of Object.entries(node)) {
    if (k === 'date' || k === 'ops:date' || k.endsWith(':date')) for (const d of arr(v)) out.push(normalizeDate(textOf(d) || d?.$))
    else if (v && typeof v === 'object') collectDates(v, out, depth + 1)
  }
  return out.filter(Boolean)
}

function attrOf(node, name) {
  if (!node || typeof node !== 'object') return undefined
  return node[`@${name}`] ?? node[name] ?? findKey(node, `@${name}`)
}

export function parseOpsSearch(payload) {
  const world = findKey(payload, 'world-patent-data') || payload
  const biblio = findKey(world, 'biblio-search') || world
  const totalRaw = findKey(biblio, '@total-result-count') ?? biblio?.['@total-result-count']
  const searchResult = findKey(biblio, 'search-result') || {}
  let docs = findKey(searchResult, 'exchange-documents') || []
  docs = arr(docs)
  const flat = []
  for (const d of docs) {
    const ex = findKey(d, 'exchange-document')
    for (const item of arr(ex)) flat.push(item)
  }
  const items = []
  for (const doc of flat) {
    if (!doc || typeof doc !== 'object') continue
    const country = String(attrOf(doc, 'country') || '').toUpperCase()
    const docNumber = String(attrOf(doc, 'doc-number') || '')
    const kind = String(attrOf(doc, 'kind') || '').toUpperCase()
    const pub = normalizePublicationNumber(`${country}${docNumber}${kind}`)
    if (!pub) continue
    const biblioData = findKey(doc, 'bibliographic-data') || {}
    const titles = arr(findKey(biblioData, 'invention-title')).map(textOf).filter(Boolean)
    const applicants = []
    const parties = findKey(biblioData, 'parties') || {}
    const appNode = findKey(parties, 'applicants') || {}
    for (const a of arr(findKey(appNode, 'applicant'))) {
      const nameNode = findKey(a, 'applicant-name') || a
      const name = textOf(findKey(nameNode, 'name')) || textOf(nameNode)
      if (name) applicants.push(name)
    }
    const pubRef = findKey(biblioData, 'publication-reference')
    const appRef = findKey(biblioData, 'application-reference')
    const prio = findKey(biblioData, 'priority-claims')
    const pubDates = collectDates(pubRef)
    const appDates = collectDates(appRef)
    const prioDates = collectDates(prio)
    const classBlob = JSON.stringify(biblioData)
    const ipc = []
    for (const m of classBlob.matchAll(/[A-H]\d{2}[A-Z]\s?\d+\s?\/\s?\d+/g)) {
      const c = cleanCode(m[0])
      if (!ipc.includes(c)) ipc.push(c)
      if (ipc.length >= 12) break
    }
    items.push({
      publicationNumber: pub,
      title: titles[0] || '(无标题)',
      applicant: applicants.join('；'),
      publicationDate: pubDates[0],
      applicationDate: appDates[0],
      priorityDate: prioDates[0],
      ipc,
      cpc: [],
      familyId: undefined,
      snippet: [titles[0], applicants.join('；')].filter(Boolean).join(' · ').slice(0, 300),
      url: `https://worldwide.espacenet.com/patent/search?q=${encodeURIComponent(pub)}`,
      source: 'epoOps',
    })
  }
  return { items, total: Number.isFinite(Number(totalRaw)) ? Number(totalRaw) : items.length }
}

export function createEpoOps({ config, cache, fetchImpl, endpoints, getCredentials, log = () => {} }) {
  const base = String(endpoints?.epoOps?.base || DEFAULT_BASE).replace(/\/+$/, '')
  const authUrl = String(endpoints?.epoOps?.auth || DEFAULT_AUTH)
  const ttlMs = Number(config.cacheTtlMs ?? 24 * 3600 * 1000)
  let tokenCache = { token: '', expiresAt: 0 }

  function credentials() {
    const c = getCredentials?.()
    if (!c?.epoOps?.configured || !c.epoOps.consumerKey || !c.epoOps.consumerSecret) {
      throw new NotConfiguredError('EPO OPS 未配置凭据：请在设置页填写 consumer key/secret，或设置环境变量 EPO_OPS_KEY / EPO_OPS_SECRET。')
    }
    return c.epoOps
  }

  async function getToken({ signal, force = false } = {}) {
    const creds = credentials()
    if (!force && tokenCache.token && Date.now() < tokenCache.expiresAt - 30000) return tokenCache.token
    const basic = Buffer.from(`${creds.consumerKey}:${creds.consumerSecret}`, 'utf8').toString('base64')
    const attempts = []
    let res
    try {
      res = await fetchText(fetchImpl, authUrl, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': 'dsh-patent-review/0.1',
        },
        body: 'grant_type=client_credentials',
        timeoutMs: Number(config.timeoutMs ?? 20000),
        retries: 1,
        retryBaseMs: Number(config.retryBaseMs ?? 600),
        signal,
        onAttempt: (a) => attempts.push(a),
        label: 'EPO OPS 认证',
      })
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attempts = (error.attempts || attempts).map((a) => ({ ...a, source: 'epoOps', queryHash: 'auth' }))
      }
      if (error instanceof HttpError && [400, 401, 403].includes(error.status)) {
        const wrapped = new NotConfiguredError(`EPO OPS 认证失败（HTTP ${error.status}）：请检查 key/secret 是否正确。`)
        wrapped.attempts = error.attempts
        throw wrapped
      }
      throw error
    }
    let payload
    try {
      payload = JSON.parse(res.text)
    } catch {
      payload = {}
    }
    const token = payload?.access_token
    if (!token) {
      const wrapped = new NotConfiguredError('EPO OPS 未返回 access_token：请检查凭据是否有效。')
      wrapped.attempts = attempts.map((a) => ({ ...a, source: 'epoOps', queryHash: 'auth' }))
      throw wrapped
    }
    const ttlSec = Math.max(60, Number(payload.expires_in) || 1200)
    tokenCache = { token, expiresAt: Date.now() + ttlSec * 1000 }
    return { token, attempts: attempts.map((a) => ({ ...a, source: 'epoOps', queryHash: 'auth' })) }
  }

  async function search(q, { num = 10, offline = false, refresh = false, signal } = {}) {
    const cql = String(q || '').trim()
    credentials()
    if (!cql) throw new HttpError(400, 'EPO OPS 检索需要非空查询')
    const range = Math.max(1, Math.min(25, Number(num) || 10))
    const key = `search:v1:${range}:${cql}`
    const publicUrl = `${base}/published-data/search?q=${encodeURIComponent(cql)}&Range=1-${range}`
    if (!refresh || offline) {
      const hit = cache.get('epoOps', key, { ttlMs, allowStale: offline })
      if (hit) return { ...hit.value, items: hit.value.items || [], cached: true, stale: hit.stale, url: publicUrl, offline }
    }
    if (offline) return { items: [], total: 0, cached: false, offlineMiss: true, url: publicUrl, fetchedAt: nowIso(), offline: true }
    const tokenInfo = await getToken({ signal })
    const token = tokenInfo.token
    const attempts = []
    if (tokenInfo.attempts?.length) attempts.push(...tokenInfo.attempts)
    const doSearch = async (forceNew = false) => {
      let tok = token
      if (forceNew) {
        const ti = await getToken({ signal, force: true })
        tok = ti.token
        if (ti.attempts?.length) attempts.push(...ti.attempts)
      }
      return fetchText(fetchImpl, publicUrl, {
        headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json', 'User-Agent': 'dsh-patent-review/0.1' },
        timeoutMs: Number(config.timeoutMs ?? 20000),
        retries: 1,
        retryBaseMs: Number(config.retryBaseMs ?? 600),
        signal,
        onAttempt: (a) => attempts.push(a),
        label: 'EPO OPS 检索',
      })
    }
    let res
    try {
      res = await doSearch(false)
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attempts = (error.attempts || attempts).map((a) => ({ ...a, source: 'epoOps', queryHash: key }))
      }
      if (error instanceof HttpError && error.status === 401) {
        tokenCache = { token: '', expiresAt: 0 }
        try {
          res = await doSearch(true)
        } catch (error2) {
          if (error2 && typeof error2 === 'object') {
            error2.attempts = (error2.attempts || attempts).map((a) => ({ ...a, source: 'epoOps', queryHash: key }))
          }
          throw error2
        }
      } else if (error instanceof HttpError && (error.status === 403 || error.status === 400)) {
        const wrapped = new NotConfiguredError(`EPO OPS 拒绝请求（HTTP ${error.status}）：请检查凭据权限/查询语法。`)
        wrapped.attempts = error.attempts
        throw wrapped
      } else {
        throw error
      }
    }
    let payload
    try {
      payload = JSON.parse(res.text)
    } catch {
      throw new HttpError(res.status, 'EPO OPS 返回非 JSON（可能被限流或接口变更）', {
        url: publicUrl,
        body: res.text,
        attempts: attempts.map((a) => ({ ...a, source: 'epoOps', queryHash: key })),
      })
    }
    const parsed = parseOpsSearch(payload)
    const value = { items: parsed.items, total: parsed.total, url: publicUrl, fetchedAt: nowIso() }
    cache.set('epoOps', key, value, { ttlMs })
    return { ...value, cached: false, attempts: attempts.map((a) => ({ ...a, source: 'epoOps', queryHash: key })) }
  }

  return { id: 'epoOps', search, base }
}
