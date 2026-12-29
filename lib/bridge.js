/**
 * DSH-native same-origin bridge for the settings page.
 * Route: POST /api/patent-review  JSON envelope {op, ...}
 * Ops: state | save | reset | test | health.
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

export function createConnectionBridge({ service, version = '0.1.0', log = () => {} }) {
  async function handleJson(request) {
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
      return jsonResponse(404, { ok: false, error: `unknown operation: ${op || '(missing)'}` })
    } catch (error) {
      const status = error instanceof UserError ? error.status || 400 : 500
      if (status >= 500) log('error', `bridge ${op}: ${errorMessage(error)}`)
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

  return { handleJson, register, paths: [BRIDGE_PATH] }
}
