/**
 * Small zero-dependency helpers shared by the patent-review plugin.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const PLUGIN_NAME = '@local/dsh-patent-review'
export const PLUGIN_VERSION = '0.1.2'
export const RULES_VERSION = 'rules-2026.12.1'
export const DISCLAIMER =
  '免责声明：本报告/本结果仅供审查辅助草稿，不构成法律结论。所有检索结果、特征对照与建议均需由具备资格的审查员或代理人人工复核；文献原文与法律状态以官方公报/登记簿为准。'

export class UserError extends Error {
  constructor(message, status = 400, code = 'bad_request') {
    super(message)
    this.name = 'UserError'
    this.status = status
    this.code = code
  }
}

export class PrivacyViolationError extends Error {
  constructor(source, mode) {
    super(`PRIVACY_VIOLATION: source "${source}" is not allowed in privacy mode "${mode}"`)
    this.name = 'PrivacyViolationError'
    this.code = 'PRIVACY_VIOLATION'
  }
}

export function errorMessage(error) {
  if (!error) return 'unknown error'
  if (typeof error === 'string') return error
  return String(error.message || error)
}

export function nowIso() {
  return new Date().toISOString()
}

export function todayIso() {
  return new Date().toISOString().slice(0, 10)
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function shortHash(value, length = 10) {
  return sha256Hex(String(value)).slice(0, length)
}

export function randomId(length = 6) {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length)
}

export function pad2(n) {
  return String(n).padStart(2, '0')
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function truncate(text, max = 500, suffix = '…') {
  const s = String(text ?? '')
  if (s.length <= max) return s
  return s.slice(0, Math.max(0, max - suffix.length)) + suffix
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

export function uniq(values) {
  return [...new Set(values.filter((v) => v !== undefined && v !== null && v !== ''))]
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
  return file
}

export function writeText(file, text) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, String(text ?? ''), 'utf8')
  return file
}

/** Remove obvious secret-looking substrings from any user/log visible text. */
export function redactSecrets(text) {
  let s = String(text ?? '')
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]')
  s = s.replace(/Basic\s+[A-Za-z0-9+/=]{4,}/gi, 'Basic [REDACTED]')
  // URL userinfo (e.g. http://user:pass@proxy:8080) must never survive redaction.
  s = s.replace(/(\/\/)[^/\s]*@/g, '$1[REDACTED]@')
  // Match both snake_case and camelCase names, quoted or unquoted delimiters, and
  // short values (>= 3 chars) so a key cannot slip through by being short or JSON-quoted.
  s = s.replace(
    /((?:api[_-]?key|consumer[_-]?key|consumer[_-]?secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|secret|password|token|authorization|x-api-key|apikey)\s*["']?\s*[=:]\s*["']?)([^\s&"',}]{3,})/gi,
    '$1[REDACTED]',
  )
  // Query-string forms such as ?key=... / &secret=... that carry no api_key name.
  s = s.replace(/([?&](?:key|secret|token)=)[^&\s"']+/gi, '$1[REDACTED]')
  // Known provider token shapes even without a field name (e.g. "key sk-..." in an error body).
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
  s = s.replace(/\b(?:ck|cs|tok)-[A-Za-z0-9_-]{8,}\b/g, (m) => m.slice(0, 2) + '-[REDACTED]')
  return s
}

/**
 * Allowlist for a configured/overridden Python executable. The PDF extractor
 * spawns this path directly (no shell), so forbid arbitrary programs: the path
 * must be absolute, exist, and its basename must be a Python interpreter name.
 */
export function isAllowedPythonPath(value) {
  const s = String(value ?? '').trim()
  if (!s || !path.isAbsolute(s)) return false
  try {
    if (!fs.statSync(s).isFile()) return false
  } catch {
    return false
  }
  const base = path.basename(s).toLowerCase()
  if (process.platform === 'win32') {
    return /^(?:python|py)(?:\d+(?:\.\d+)*)?w?\.exe$/.test(base)
  }
  return /^python(?:\d+(?:\.\d+)*)?$/.test(base)
}

/** RFC-4122-ish style safe segment for a directory name. */
export function safeSegment(value, fallback = 'case') {
  const s = String(value ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
  return s || fallback
}

export function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '')
}

export function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '')
}

/** Normalize a date-like value to YYYY-MM-DD; returns undefined when invalid. */
export function normalizeDate(value) {
  if (value === undefined || value === null) return undefined
  const s = String(value).trim()
  if (!s) return undefined
  let m = s.match(/(\d{4})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?/)
  if (!m) m = s.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (!m) return undefined
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 1900 || y > 2200) return undefined
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return undefined
  return `${y}-${pad2(mo)}-${pad2(d)}`
}

export function isIsoDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && normalizeDate(value) === value
}

export function earliestDate(...dates) {
  const list = dates.map(normalizeDate).filter(Boolean).sort()
  return list[0]
}

export function yearsBetween(earlier, later) {
  const a = normalizeDate(earlier)
  const b = normalizeDate(later)
  if (!a || !b) return null
  return (Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / (365.25 * 24 * 3600 * 1000)
}

/** Map with bounded concurrency; never rejects early (caller handles per-item errors). */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit || 1, items.length || 1)) }, async () => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

export function formatBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(2)} MB`
}
