/**
 * File cache for source responses. Keys are hashed; raw queries or secrets are
 * never written to the cache files.
 */

import fs from 'node:fs'
import path from 'node:path'

import { ensureDir, readJson, sha256Hex, writeJson } from './util.js'

export function createCache({ dataDir, defaultTtlMs = 24 * 60 * 60 * 1000 }) {
  const root = path.join(dataDir, 'cache')

  function fileFor(source, key) {
    return path.join(root, source, `${sha256Hex(key).slice(0, 40)}.json`)
  }

  function get(source, key, { ttlMs = defaultTtlMs, allowStale = false } = {}) {
    const file = fileFor(source, key)
    let entry
    try {
      entry = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return undefined
    }
    if (!entry || typeof entry !== 'object' || entry.value === undefined) return undefined
    const age = Date.now() - Number(entry.at || 0)
    const ttl = Number(entry.ttlMs ?? ttlMs)
    const fresh = age >= 0 && age <= ttl
    if (!fresh && !allowStale) return undefined
    return { value: entry.value, cached: true, stale: !fresh, ageMs: age, at: entry.at }
  }

  function set(source, key, value, { ttlMs = defaultTtlMs } = {}) {
    try {
      const file = fileFor(source, key)
      ensureDir(path.dirname(file))
      writeJson(file, { key: sha256Hex(key).slice(0, 16), at: Date.now(), ttlMs, value })
      return true
    } catch {
      return false
    }
  }

  function clear(source) {
    const dir = source ? path.join(root, source) : root
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }

  return { root, get, set, clear, fileFor, readJson }
}
