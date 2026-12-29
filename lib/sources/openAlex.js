/**
 * OpenAlex (NPL / scholarly works) adapter. Free, no key required for basic
 * search; an optional key can be supplied via credentials/env.
 */

import { fetchText, NotConfiguredError } from '../http.js'
import { nowIso } from '../util.js'

const DEFAULT_BASE = 'https://api.openalex.org'

function reconstructAbstract(inv) {
  if (!inv || typeof inv !== 'object') return ''
  const slots = []
  for (const [word, positions] of Object.entries(inv)) {
    if (!Array.isArray(positions)) continue
    for (const p of positions) if (Number.isInteger(p) && p >= 0 && p < 2000) slots[p] = word
  }
  return slots.filter(Boolean).join(' ')
}

export function parseOpenAlex(payload) {
  const results = Array.isArray(payload?.results) ? payload.results : []
  const items = []
  for (const r of results) {
    if (!r || typeof r !== 'object') continue
    const id = String(r.id || '')
    const shortId = id.split('/').pop() || `W${items.length + 1}`
    const authors = Array.isArray(r.authorships) ? r.authorships.map((a) => a?.author?.display_name).filter(Boolean) : []
    const venue = r.primary_location?.source?.display_name || r.host_venue?.display_name || ''
    const doi = r.doi || undefined
    const landing = r.primary_location?.landing_page_url || r.primary_location?.pdf_url || undefined
    const abstract = reconstructAbstract(r.abstract_inverted_index)
    const snip = (abstract || `${r.type || 'work'}${venue ? ' · ' + venue : ''}${r.cited_by_count !== undefined ? ' · cited_by ' + r.cited_by_count : ''}`).slice(0, 320)
    items.push({
      publicationNumber: `NPL:${shortId}`,
      recordId: `NPL:${shortId}`,
      isNpl: true,
      title: String(r.display_name || r.title || '(无标题)').trim(),
      applicant: authors.slice(0, 4).join('；'),
      authors,
      publicationDate: r.publication_date || undefined,
      publicationYear: r.publication_year || undefined,
      priorityDate: undefined,
      applicationDate: undefined,
      ipc: [],
      cpc: [],
      snippet: snip,
      url: doi || landing || id || `https://openalex.org/${shortId}`,
      source: 'openAlex',
      type: r.type || undefined,
      venue,
      doi,
    })
  }
  return { items, total: Number(payload?.meta?.count ?? items.length) }
}

export function createOpenAlex({ config, cache, fetchImpl, endpoints, getCredentials, log = () => {} }) {
  const base = String(endpoints?.openAlex?.base || DEFAULT_BASE).replace(/\/+$/, '')
  const ttlMs = Number(config.cacheTtlMs ?? 24 * 3600 * 1000)

  function sanitizeUrl(u) {
    return String(u).replace(/([?&]api_key=)[^&]+/gi, '$1[REDACTED]')
  }

  async function search(q, { num, offline = false, refresh = false, signal } = {}) {
    const query = String(q || '').trim()
    if (!query) throw new NotConfiguredError('OpenAlex 检索需要非空 query')
    const perPage = Math.max(1, Math.min(25, Number(num) || Number(config.openAlexPerPage) || 8))
    const key = `search:v1:${perPage}:${query}`
    const publicUrl = `${base}/works?search=${encodeURIComponent(query)}&per-page=${perPage}`
    if (!refresh || offline) {
      const hit = cache.get('openAlex', key, { ttlMs, allowStale: offline })
      if (hit) return { ...hit.value, items: hit.value.items || [], cached: true, stale: hit.stale, url: publicUrl, offline }
    }
    if (offline) return { items: [], total: 0, cached: false, offlineMiss: true, url: publicUrl, fetchedAt: nowIso(), offline: true }
    const creds = getCredentials?.()
    const apiKey = creds?.openAlex?.apiKey || ''
    const params = new URLSearchParams({ search: query, 'per-page': String(perPage) })
    if (apiKey) params.set('api_key', apiKey)
    const url = `${base}/works?${params.toString()}`
    const attempts = []
    try {
      const res = await fetchText(fetchImpl, url, {
        headers: {
          'User-Agent': 'dsh-patent-review/0.1 (DeepSeek Harness plugin; mailto:patent-review@example.invalid)',
          Accept: 'application/json',
        },
        timeoutMs: Number(config.timeoutMs ?? 20000),
        retries: 2,
        retryBaseMs: Number(config.retryBaseMs ?? 600),
        signal,
        sanitizeUrl,
        onAttempt: (a) => attempts.push(a),
        label: 'OpenAlex 检索',
      })
      const payload = JSON.parse(res.text)
      const parsed = parseOpenAlex(payload)
      const value = { items: parsed.items, total: parsed.total, url: publicUrl, fetchedAt: nowIso() }
      cache.set('openAlex', key, value, { ttlMs })
      return { ...value, cached: false, attempts: attempts.map((a) => ({ ...a, source: 'openAlex', queryHash: key })) }
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attempts = (error.attempts || attempts).map((a) => ({ ...a, source: 'openAlex', queryHash: key }))
      }
      if (error?.status === 401 || error?.status === 403) {
        throw new NotConfiguredError('OpenAlex 返回 401/403：未授权或共享额度受限；可配置 OPENALEX_KEY（或在 https://openalex.org/settings/api 申请免费 key）')
      }
      if (error?.status === 429) {
        throw new NotConfiguredError('OpenAlex 返回 429（共享日额度已用尽）；可稍后重试或配置 OPENALEX_KEY')
      }
      throw error
    }
  }

  return { id: 'openAlex', search, base }
}
