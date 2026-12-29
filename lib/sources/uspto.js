/**
 * USPTO Open Data Portal adapter (best-effort). Disabled by default; requires
 * USPTO_API_KEY (or settings credentials). No key -> NotConfiguredError.
 */

import { fetchText, NotConfiguredError, HttpError } from '../http.js'
import { nowIso } from '../util.js'

const DEFAULT_BASE = 'https://api.uspto.gov'

function firstText(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (v && typeof v === 'object') {
      const inner = v.text ?? v.value ?? v.name
      if (typeof inner === 'string' && inner.trim()) return inner.trim()
    }
  }
  return ''
}

export function parseUspto(payload) {
  const bag = payload?.patentFileWrapperDataBag || payload?.results || payload?.data || []
  const items = []
  for (const p of Array.isArray(bag) ? bag : []) {
    if (!p || typeof p !== 'object') continue
    const appNo = firstText(p.applicationNumberText, p.applicationNumber)
    const pubBag = Array.isArray(p.publicationBag) ? p.publicationBag[0] : p.publicationBag
    const pubNo = firstText(p.publicationNumber, p.publicationNumberText, p.earliestPublicationNumber, pubBag?.publicationNumberText, pubBag?.publicationNumber)
    const id = pubNo || appNo
    if (!id) continue
    const title = firstText(p.inventionTitle, p.title)
    const applicants = []
    for (const a of p.applicantBag || p.applicants || p.inventorBag || []) {
      const name = firstText(a.applicantName, a.name, a.applicantNameText, a.inventorName)
      if (name) applicants.push(name)
    }
    const ipc = []
    for (const c of p.ipcClassificationBag || p.ipc || []) {
      const code = firstText(c.ipcCode, c.classificationCode, c.code)
      if (code) ipc.push(code.replace(/\s+/g, ''))
    }
    items.push({
      publicationNumber: id,
      recordId: id,
      title: title || '(无标题)',
      applicant: applicants.join('；'),
      publicationDate: firstText(p.publicationDate, p.earliestPublicationDate, pubBag?.publicationDate) || undefined,
      applicationDate: firstText(p.filingDate, p.applicationFilingDate, p.applicationFilingDate, p.applicationStatusBag?.[0]?.applicationFilingDate) || undefined,
      priorityDate: firstText(p.priorityDate, p.earliestPriorityDate, p.applicationStatusBag?.[0]?.earliestPriorityDate) || undefined,
      ipc,
      cpc: [],
      snippet: [title, applicants.join('；')].filter(Boolean).join(' · ').slice(0, 300),
      url: `https://patents.google.com/patent/${encodeURIComponent(id)}/en`,
      source: 'uspto',
    })
  }
  return { items, total: Number(payload?.totalNumFound ?? payload?.total ?? items.length) || items.length }
}

export function createUspto({ config, cache, fetchImpl, endpoints, getCredentials, log = () => {} }) {
  const base = String(endpoints?.uspto?.base || DEFAULT_BASE).replace(/\/+$/, '')
  const ttlMs = Number(config.cacheTtlMs ?? 24 * 3600 * 1000)

  function credentials() {
    const c = getCredentials?.()
    if (!c?.uspto?.configured || !c.uspto.apiKey) {
      throw new NotConfiguredError('USPTO 未配置 API key：请在设置页填写，或设置环境变量 USPTO_API_KEY。')
    }
    return c.uspto
  }

  async function search(q, { num = 10, offline = false, refresh = false, signal } = {}) {
    const query = String(q || '').trim()
    const apiKey = credentials().apiKey
    if (!query) throw new HttpError(400, 'USPTO 检索需要非空查询')
    const limit = Math.max(1, Math.min(25, Number(num) || 10))
    const key = `search:v1:${limit}:${query}`
    const publicUrl = `${base}/api/v1/patent/applications/search?q=${encodeURIComponent(query)}&limit=${limit}`
    if (!refresh || offline) {
      const hit = cache.get('uspto', key, { ttlMs, allowStale: offline })
      if (hit) return { ...hit.value, items: hit.value.items || [], cached: true, stale: hit.stale, url: publicUrl, offline }
    }
    if (offline) return { items: [], total: 0, cached: false, offlineMiss: true, url: publicUrl, fetchedAt: nowIso(), offline: true }
    const attempts = []
    let res
    try {
      res = await fetchText(fetchImpl, publicUrl, {
        headers: { 'X-API-KEY': apiKey, Accept: 'application/json', 'User-Agent': 'dsh-patent-review/0.1' },
        timeoutMs: Number(config.timeoutMs ?? 20000),
        retries: 1,
        retryBaseMs: Number(config.retryBaseMs ?? 600),
        signal,
        onAttempt: (a) => attempts.push(a),
        label: 'USPTO 检索',
      })
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attempts = (error.attempts || attempts).map((a) => ({ ...a, source: 'uspto', queryHash: key }))
      }
      if (error instanceof HttpError && [401, 403].includes(error.status)) {
        const wrapped = new NotConfiguredError(`USPTO 拒绝请求（HTTP ${error.status}）：请检查 USPTO_API_KEY 是否有效。`)
        wrapped.attempts = error.attempts
        throw wrapped
      }
      throw error
    }
    let payload
    try {
      payload = JSON.parse(res.text)
    } catch {
      throw new HttpError(res.status, 'USPTO 返回非 JSON（可能接口变更）', {
        url: publicUrl,
        body: res.text,
        attempts: attempts.map((a) => ({ ...a, source: 'uspto', queryHash: key })),
      })
    }
    const parsed = parseUspto(payload)
    const value = { items: parsed.items, total: parsed.total, url: publicUrl, fetchedAt: nowIso() }
    cache.set('uspto', key, value, { ttlMs })
    return { ...value, cached: false, attempts: attempts.map((a) => ({ ...a, source: 'uspto', queryHash: key })) }
  }

  return { id: 'uspto', search, base }
}
