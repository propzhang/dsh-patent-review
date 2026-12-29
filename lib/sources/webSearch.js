/**
 * Official DSH web_search source. Calls the Host `web` service
 * (ctx.get('web').search) directly from the plugin when available; when the
 * profile has no usable provider it degrades to `not_configured` and the skill
 * tells the main agent to run web_search itself and pass seed_hits instead.
 */

import { NotConfiguredError } from '../http.js'
import { extractPubFromText } from '../html.js'
import { nowIso, redactSecrets, shortHash } from '../util.js'

export function createWebSearch({ ctx, config, log = () => {} }) {
  const getWeb = () => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('web') : ctx?.web
    } catch {
      return undefined
    }
  }

  async function search(query, { maxResults = 8, offline = false, signal } = {}) {
    const q = String(query || '').trim()
    if (!q) throw new NotConfiguredError('webSearch 需要非空 query')
    if (offline) return { items: [], total: 0, offlineMiss: true, url: 'web.search', fetchedAt: nowIso(), offline: true }
    const web = getWeb()
    if (!web || typeof web.search !== 'function') {
      throw new NotConfiguredError('当前 profile 未提供可用的 web.search（官方 web_search）；可由主智能体先调用 web_search 并将结果作为 seed_hits 传入。')
    }
    try {
      if (typeof web.searchReady === 'function') {
        const ready = await web.searchReady().catch(() => true)
        if (ready === false) throw new NotConfiguredError('官方 web.search 当前不可用（未配置搜索 provider 或凭据）。')
      }
      const result = await web.search({ query: q, maxResults: Math.max(1, Math.min(20, Number(maxResults) || 8)) }, signal)
      const sources = Array.isArray(result?.sources) ? result.sources : []
      const items = []
      const seen = new Set()
      for (const s of sources) {
        if (!s || typeof s !== 'object') continue
        const url = String(s.url || '')
        const title = String(s.title || '').replace(/\s+/g, ' ').trim()
        const snippet = String(s.snippet || s.summary || result?.content || '').replace(/\s+/g, ' ').trim().slice(0, 400)
        if (!url && !title) continue
        const pub = extractPubFromText(`${url} ${title} ${snippet}`)
        const publicationDate = s.publishedAt ? String(s.publishedAt).slice(0, 10) : undefined
        if (pub) {
          if (seen.has(pub)) continue
          seen.add(pub)
          items.push({
            publicationNumber: pub,
            title: title || `(web) ${pub}`,
            applicant: '',
            publicationDate,
            priorityDate: undefined,
            applicationDate: undefined,
            ipc: [],
            cpc: [],
            snippet,
            url: url || `https://patents.google.com/patent/${pub}/zh`,
            source: 'webSearch',
          })
        } else {
          const id = `WEB:${shortHash(url || title, 10)}`
          if (seen.has(id)) continue
          seen.add(id)
          items.push({
            publicationNumber: '',
            recordId: id,
            isNpl: true,
            title: title || '(web result)',
            applicant: '',
            publicationDate,
            priorityDate: undefined,
            applicationDate: undefined,
            ipc: [],
            cpc: [],
            snippet,
            url,
            source: 'webSearch',
          })
        }
      }
      return {
        items,
        total: items.length,
        url: 'web.search（DSH 官方搜索服务）',
        fetchedAt: nowIso(),
        cached: false,
        attempts: [{ url: 'web.search（DSH 官方搜索服务）', source: 'webSearch', queryHash: 'websearch:' + shortHash(q), at: nowIso(), label: '官方 web_search' }],
      }
    } catch (error) {
      if (error instanceof NotConfiguredError) throw error
      const msg = redactSecrets(String(error?.message || error || ''))
      if (error?.code?.startsWith?.('WEB_') || /WEB_PROVIDER|UNAVAILABLE|not\s+configured|no\s+usable|未配置|not\s+ready/i.test(msg) || [401, 403].includes(error?.status)) {
        throw new NotConfiguredError(`官方 web.search 不可用：${msg.slice(0, 200)}。可由主智能体先调用 web_search 并将结果作为 seed_hits 传入。`)
      }
      throw error
    }
  }

  return { id: 'webSearch', search, base: 'web.search' }
}
