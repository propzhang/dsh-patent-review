/**
 * DSH-native same-origin bridge for the settings page.
 * Route: POST /api/patent-review  JSON envelope {op, ...}
 * Ops: state | save | reset | test | testProxy | health.
 * Secrets are write-only: responses never contain credential values.
 */

import { UserError, errorMessage, redactSecrets } from './util.js'

export const BRIDGE_PATH = '/api/patent-review'

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

/** Recursively redact strings in a response value (used for proxy test results). */
function redactDeep(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, depth + 1)
    return out
  }
  return value
}

export function createConnectionBridge({ service, version = '0.1.2', log = () => {} }) {
  /**
   * Low-cost defense in depth on top of DSH's /api owner + Origin trust layer.
   * - If Origin is present it must match the request URL's origin (or Host).
   * - Sec-Fetch-Site, when present, must be same-origin or none.
   * - Content-Type, when present, must be application/json.
   * Requests with none of these headers (local CLI/curl without Origin) are
   * still allowed so command-line use is not broken; DSH's auth layer remains
   * the primary gate.
   */
  function checkRequestTrust(request) {
    const headers = request?.headers
    if (!headers || typeof headers.get !== 'function') return null
    let requestOrigin = ''
    try {
      requestOrigin = new URL(request.url).origin
    } catch {}
    const origin = headers.get('origin')
    if (origin && origin !== 'null') {
      let originHost = ''
      try {
        originHost = new URL(origin).host
      } catch {
        return '跨源 Origin 被拒绝'
      }
      let expectedHost = ''
      try {
        expectedHost = new URL(request.url).host
      } catch {}
      const hostHeader = headers.get('host')
      if (!expectedHost && hostHeader) expectedHost = hostHeader
      if (!originHost || !expectedHost || originHost !== expectedHost) return '跨源 Origin 被拒绝'
    } else if (origin === 'null') {
      return '跨源 Origin 被拒绝'
    }
    const site = headers.get('sec-fetch-site')
    if (site && !['same-origin', 'none'].includes(String(site).toLowerCase())) return '跨站请求被拒绝（Sec-Fetch-Site）'
    // Browsers always send Origin/Sec-Fetch-Site on cross-site POSTs; only then
    // enforce JSON Content-Type. Header-less local CLI requests (Node adds
    // text/plain for string bodies) keep working and rely on DSH's auth layer.
    const browserHint = Boolean(origin || site)
    const contentType = headers.get('content-type')
    if (browserHint && contentType && !/^application\/json\b/i.test(String(contentType))) return 'Content-Type 必须为 application/json'
    return null
  }

  async function handleJson(request) {
    const trustError = checkRequestTrust(request)
    if (trustError) return jsonResponse(403, { ok: false, error: trustError })
    let body
    try {
      body = await request.json()
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('body must be an object')
    } catch (error) {
      return jsonResponse(400, { ok: false, error: `无效的 JSON 请求体：${errorMessage(error)}` })
    }
    const op = typeof body.op === 'string' ? body.op : ''
    try {
      if (op === 'health') return jsonResponse(200, { ok: true, plugin: 'dsh-patent-review', version })
      if (op === 'state' || op === 'status') return jsonResponse(200, { ok: true, action: 'state', ...service.configStore.getPublicConfig(), version })
      if (op === 'save' || op === 'set') {
        const patch = body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch) ? body.patch : {}
        const credentials = body.credentials && typeof body.credentials === 'object' && !Array.isArray(body.credentials) ? body.credentials : undefined
        const clearCredentials = Array.isArray(body.clearCredentials) ? body.clearCredentials : undefined
        const r = await service.config({ action: 'set', patch, credentials, clearCredentials })
        return jsonResponse(200, { ...r, action: 'state', version })
      }
      if (op === 'reset') {
        const r = await service.config({ action: 'reset' })
        return jsonResponse(200, { ...r, action: 'state', version })
      }
      if (op === 'test') {
        const r = await service.config({ action: 'test', source: body.source })
        return jsonResponse(200, { ...r, action: 'state', version })
      }
      if (op === 'testProxy' || op === 'test-proxy' || op === 'proxy-test' || op === 'proxyTest') {
        const r = await service.config({ action: 'testProxy' })
        return jsonResponse(200, { ...redactDeep(r), action: 'state', version })
      }
      return jsonResponse(404, { ok: false, error: `unknown operation: ${op || '(missing)'}` })
    } catch (error) {
      const status = error instanceof UserError ? error.status || 400 : 500
      if (status >= 500) log('error', `bridge ${op}: ${redactSecrets(errorMessage(error))}`)
      return jsonResponse(status, { ok: false, error: redactSecrets(errorMessage(error)).slice(0, 600) })
    }
  }

  function register(connection) {
    const dispose = connection.fetch.register({
      path: BRIDGE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => handleJson(request),
    })
    return () => {
      try {
        dispose?.()
      } catch {}
    }
  }

  return { handleJson, register, paths: [BRIDGE_PATH], checkRequestTrust }
}
