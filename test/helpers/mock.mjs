/**
 * Local mock HTTP server for Google Patents XHR/detail, OpenAlex, EPO OPS and
 * USPTO. Tests assert request counts on this server to prove that disabled
 * sources and strict/offline reviews make zero outbound requests.
 */

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createService } from '../../lib/service.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const FIXTURES = path.join(HERE, '..', 'fixtures')

export function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8')
}

export function fixturePath(name) {
  return path.join(FIXTURES, name)
}

const DETAIL_FILES = {
  CN110123456A: 'gp-D1.html',
  CN111222333A: 'gp-D2.html',
  CN112333444A: 'gp-D3.html',
  CN115832199A: 'gp-D4.html',
  CN115832199B: 'gp-real-meta.html',
  CN113444555A: 'gp-D4.html',
}

export async function startMock() {
  const state = {
    requests: [],
    counts: {},
    failNext: {},
    delayMs: 0,
    active: 0,
    maxActive: 0,
    close: async () => {},
    base: '',
    endpoints: {},
    total: () => state.requests.length,
    resetCounts: () => {
      state.requests = []
      state.counts = {}
    },
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const p = u.pathname
    let key = 'unknown'
    if (p === '/xhr/query') key = 'googlePatentsSearch'
    else if (p.startsWith('/patent/')) key = 'googlePatentsDetail'
    else if (p === '/works') key = 'openAlex'
    else if (p === '/3.2/auth/accesstoken') key = 'epoOpsAuth'
    else if (p.startsWith('/3.2/rest-services/')) key = 'epoOps'
    else if (p.startsWith('/api/v1/patent/')) key = 'uspto'
    state.requests.push({ method: req.method, path: p, url: req.url, key, at: Date.now() })
    state.counts[key] = (state.counts[key] || 0) + 1
    state.active += 1
    state.maxActive = Math.max(state.maxActive, state.active)
    res.on('finish', () => {
      state.active = Math.max(0, state.active - 1)
    })
    if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs))
    const fail = state.failNext[key]
    if (fail && fail.times > 0) {
      fail.times -= 1
      res.writeHead(fail.status || 503, { 'Content-Type': fail.contentType || 'text/plain' })
      res.end(fail.body ?? 'mock failure')
      return
    }
    try {
      if (key === 'googlePatentsSearch') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(fixture('gp-xhr.json'))
        return
      }
      if (key === 'googlePatentsDetail') {
        const m = p.match(/^\/patent\/([A-Z0-9]+)\/(?:zh|en)$/i)
        const file = m ? DETAIL_FILES[m[1].toUpperCase()] : undefined
        if (!file) {
          res.writeHead(404, { 'Content-Type': 'text/plain' })
          res.end('not found')
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(fixture(file))
        return
      }
      if (key === 'openAlex') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(fixture('openalex.json'))
        return
      }
      if (key === 'epoOpsAuth') {
        const auth = req.headers.authorization || ''
        if (!auth.startsWith('Basic ')) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_client' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'mock-access-token', expires_in: 1200, token_type: 'Bearer' }))
        return
      }
      if (key === 'epoOps') {
        if (req.headers.authorization !== 'Bearer mock-access-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_token' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(fixture('ops-search.json'))
        return
      }
      if (key === 'uspto') {
        if (req.headers['x-api-key'] !== 'mock-uspto-key') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid api key' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(fixture('uspto.json'))
        return
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('not found')
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end(String(error))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  state.base = `http://127.0.0.1:${port}`
  state.endpoints = {
    googlePatents: { base: state.base },
    openAlex: { base: state.base },
    epoOps: { base: `${state.base}/3.2/rest-services`, auth: `${state.base}/3.2/auth/accesstoken` },
    uspto: { base: state.base },
  }
  state.close = () => new Promise((resolve) => server.close(() => resolve()))
  return state
}

export function tempDir(prefix = 'dsh-patent-review-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** Build a service wired to a mock server with fast retry/cache settings. */
export function makeService({ mock, dataDir, patch, web, fetchImpl } = {}) {
  const { dataDir: patchDir, ...restPatch } = patch || {}
  const dir = dataDir || patchDir || tempDir()
  const ctx = {
    get(name) {
      if (name === 'web') return web
      return undefined
    },
  }
  const service = createService({
    ctx,
    dataDir: dir,
    fetchImpl: fetchImpl || globalThis.fetch,
    endpoints: mock?.endpoints,
    log: () => {},
  })
  if (patch !== null) {
    service.configStore.applyPatch({
      sources: { webSearch: false, googlePatents: true, epoOps: false, uspto: false, openAlex: false, localCn: false },
      rateLimitMs: 0,
      retryBaseMs: 5,
      timeoutMs: 5000,
      cacheTtlMs: 60000,
      ...restPatch,
    })
  }
  return { service, dataDir: dir }
}

export function fakeWeb(handler) {
  const calls = []
  const web = {
    calls,
    async searchReady() {
      return true
    },
    async search(request) {
      calls.push(request)
      if (handler) return handler(request)
      return {
        content: 'mock web results',
        truncated: false,
        sources: [
          { url: 'https://patents.google.com/patent/CN110123456A/zh', title: '一种钠离子电池正极极片及其制备方法', snippet: '钠离子电池正极极片 集流体 活性物质层' },
          { url: 'https://example.org/blog/sodium', title: 'Sodium ion battery overview', snippet: 'A non-patent web page' },
        ],
      }
    },
  }
  return web
}
