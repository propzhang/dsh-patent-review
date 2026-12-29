/**
 * Fetch with per-attempt timeout, bounded retry with backoff, and a per-source
 * rate limiter. Every real attempt is reported through `onAttempt` so the
 * review can build an outbound audit trail; strict mode never reaches here.
 */

import { sleep } from './util.js'

/** Actionable Chinese hints keyed by public network errorCode. */
export const NETWORK_HINTS = {
  NETWORK_PROXY: '网络连接失败：请检查本机网络；如需通过代理访问，请到设置→网络代理配置。',
  PROXY_UNREACHABLE: '无法连接代理服务器：请检查设置→网络代理中的代理地址/端口以及代理程序是否已启动。',
  PROXY_AUTH: '代理认证失败（HTTP 407）：请检查设置→网络代理中的代理用户名/密码。',
  PROXY_UNAVAILABLE:
    '代理已启用但当前不可用（undici 缺失 / 不支持 SOCKS 或 PAC），已拒绝直连；请在设置→网络代理改用手动 http 代理或关闭代理。',
  NETWORK_TIMEOUT: '网络请求超时：请检查本机网络后重试；如需代理请到设置→网络代理配置。',
  CERT_ERROR: 'TLS 证书校验失败：请检查代理/目标证书与系统时间；如为代理拦截 HTTPS，请信任证书或改用手动代理。',
  UND_ERR_INVALID_ARG: '代理参数无效：请检查设置→网络代理中的代理地址（仅支持 http/https，不允许内嵌用户名密码）。',
}

/** Public, stable error codes for network/proxy failures. */
export const NETWORK_ERROR_CODES = [
  'NETWORK_PROXY',
  'PROXY_UNREACHABLE',
  'PROXY_AUTH',
  'PROXY_UNAVAILABLE',
  'NETWORK_TIMEOUT',
  'UND_ERR_INVALID_ARG',
]

const TIMEOUT_CAUSE_CODES = new Set(['TIMEOUT', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const PROXY_CONN_CODES = new Set(['UND_ERR_PRX_CONN', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'])
const CERT_PATTERN = /^(?:CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_CERT_ALTNAME_INVALID|ERR_SSL_|UNABLE_TO_GET_ISSUER_CERT)/i

function errorChain(error) {
  const codes = []
  const messages = []
  const seen = new Set()
  const visit = (err, depth) => {
    if (!err || depth > 6) return
    if (typeof err === 'string') {
      messages.push(err)
      return
    }
    if (typeof err !== 'object') return
    if (seen.has(err)) return
    seen.add(err)
    const c = err.code ?? err.errno
    if (c !== undefined && c !== null && c !== '' && !codes.includes(String(c))) codes.push(String(c))
    if (err.message) messages.push(String(err.message))
    if (Array.isArray(err.errors)) for (const e of err.errors) visit(e, depth + 1)
    if (err.cause) visit(err.cause, depth + 1)
  }
  visit(error, 0)
  return { codes, messages }
}

/**
 * Map an underlying fetch/undici/node/proxy error to a public errorCode.
 * `via === 'proxy'` marks errors that happened while a proxy route was used.
 */
export function networkCode(error, { via = '', proxy = false, timedOut = false } = {}) {
  const proxyUsed = proxy === true || via === 'proxy'
  const name = String(error?.name || '')
  if (timedOut || name === 'TimeoutError' || error?.code === 'TIMEOUT') return 'NETWORK_TIMEOUT'
  if (error && typeof error === 'object' && NETWORK_ERROR_CODES.includes(error.code)) return error.code
  const { codes, messages } = errorChain(error)
  const all = messages.join(' | ')
  const has = (set) => codes.some((c) => set.has(c.toUpperCase()))
  if (codes.some((c) => TIMEOUT_CAUSE_CODES.has(c.toUpperCase()))) return 'NETWORK_TIMEOUT'
  if (codes.includes('PROXY_AUTH') || (proxyUsed && /proxy response \(407\)|proxy authentication|proxy[- ]?auth|\b407\b/i.test(all))) return 'PROXY_AUTH'
  if (codes.includes('UND_ERR_INVALID_ARG')) return 'UND_ERR_INVALID_ARG'
  if (codes.includes('PROXY_UNAVAILABLE')) return 'PROXY_UNAVAILABLE'
  const certCode = codes.find((c) => CERT_PATTERN.test(c))
  if (certCode) return certCode.startsWith('CERT_') ? certCode.toUpperCase() : 'CERT_ERROR'
  if (/certificate|self[- ]signed|unable to verify|tls handshake/i.test(all) && !/timeout/i.test(all)) return 'CERT_ERROR'
  if (proxyUsed && (has(PROXY_CONN_CODES) || codes.includes('UND_ERR_PRX_CONN') || codes.includes('UND_ERR_SOCKET'))) return 'PROXY_UNREACHABLE'
  if (codes.includes('UND_ERR_PRX_CONN')) return 'PROXY_UNREACHABLE'
  return 'NETWORK_PROXY'
}

export function networkHint(errorCode, { via = '' } = {}) {
  const code = String(errorCode || 'NETWORK_PROXY')
  if (code === 'NETWORK_TIMEOUT') {
    return via === 'proxy'
      ? '通过代理连接超时：请检查设置→网络代理中的代理地址/认证/证书或代理程序是否可用。'
      : NETWORK_HINTS.NETWORK_TIMEOUT
  }
  if (/^CERT_/i.test(code)) return NETWORK_HINTS.CERT_ERROR
  if (code === 'NETWORK_PROXY' && via === 'proxy') {
    return '通过代理请求失败：请检查设置→网络代理中的代理地址/认证/证书/代理程序状态。'
  }
  return NETWORK_HINTS[code] || NETWORK_HINTS.NETWORK_PROXY
}

/** Deterministic proxy/auth/cert/config failures are not worth retrying. */
export function isNonRetryableNetworkCode(code) {
  return (
    code === 'PROXY_UNAVAILABLE' ||
    code === 'PROXY_AUTH' ||
    code === 'PROXY_UNREACHABLE' ||
    code === 'UND_ERR_INVALID_ARG' ||
    /^CERT_/i.test(String(code || ''))
  )
}

function describeCause(error) {
  const { codes, messages } = errorChain(error)
  const rootMessage = [...messages].reverse().find((m) => !/^fetch failed\.?$/i.test(String(m).trim())) || messages[0] || ''
  const causeCode =
    (error && typeof error === 'object' && error.code && !['NETWORK', 'TIMEOUT', 'ABORTED'].includes(String(error.code)) ? String(error.code) : '') ||
    codes.find((c) => c !== 'NETWORK' && c !== 'TIMEOUT') ||
    ''
  return { causeCode, rootMessage: String(rootMessage || 'network error').slice(0, 300) }
}

export class HttpError extends Error {
  constructor(status, message, { url, body, attempts, antiBot = false } = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.url = url
    this.bodyPreview = body ? String(body).slice(0, 300) : ''
    this.antiBot = Boolean(antiBot || looksLikeAntiBot(body))
    if (this.antiBot) this.code = status === 503 ? 'HTTP_503_ANTIBOT' : `HTTP_${status}_ANTIBOT`
    else this.code = status === 429 ? 'HTTP_429' : status >= 500 ? 'HTTP_5XX' : `HTTP_${status}`
    if (Array.isArray(attempts)) this.attempts = attempts
  }
}

export class TimeoutError extends Error {
  constructor(message = 'request timed out') {
    super(message)
    this.name = 'TimeoutError'
    this.code = 'TIMEOUT'
  }
}

export class NotConfiguredError extends Error {
  constructor(message) {
    super(message)
    this.name = 'NotConfiguredError'
    this.code = 'NOT_CONFIGURED'
  }
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

/** Detect Google/edge anti-automation challenge pages (503 HTML). */
export function looksLikeAntiBot(text) {
  const s = String(text || '').slice(0, 8000)
  return /automated\s+queries|unusual\s+traffic|we['’]?re\s+sorry|sorry\/index|not\s+a\s+robot|recaptcha|verify\s+you\s+are\s+(a\s+)?human/i.test(s)
}

export function createRateLimiter(minIntervalMs = 0) {
  let chain = Promise.resolve()
  let lastAt = 0
  return function schedule(fn) {
    const run = chain.then(async () => {
      const wait = minIntervalMs - (Date.now() - lastAt)
      if (wait > 0) await sleep(wait)
      lastAt = Date.now()
      return fn()
    })
    chain = run.catch(() => {})
    return run
  }
}

export async function fetchText(fetchImpl, url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 20000,
    retries = 3,
    retryBaseMs = 600,
    signal,
    onAttempt,
    sanitizeUrl,
    label = '',
    transport: transportOption,
  } = options
  const safeUrl = sanitizeUrl ? sanitizeUrl(url) : url
  const doFetch = fetchImpl || globalThis.fetch
  if (typeof doFetch !== 'function') throw new HttpError(0, '当前环境没有可用的 fetch 实现')
  const transport = transportOption || (typeof doFetch === 'function' ? doFetch.__transport : undefined)
  const attempts = []
  let lastError
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) {
      const err = new Error('aborted')
      err.name = 'AbortError'
      err.code = 'ABORTED'
      throw err
    }
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        controller.abort()
      } catch {}
    }, Math.max(1, timeoutMs))
    const onExternalAbort = () => {
      try {
        controller.abort()
      } catch {}
    }
    if (signal) signal.addEventListener('abort', onExternalAbort, { once: true })
    let response
    let text
    const startedAt = Date.now()
    const record = { url: safeUrl, method, at: new Date().toISOString(), attempt: attempt + 1, label }
    attempts.push(record)
    try {
      try {
        onAttempt?.(record)
      } catch {}
      const init = { method, headers, body, signal: controller.signal, redirect: 'follow' }
      const meta = {
        onRoute: (route) => {
          if (!route || typeof route !== 'object') return
          if (route.via) record.via = route.via
          if (route.proxyHost) record.proxyHost = route.proxyHost
          if (route.source) record.source = route.source
          if (route.errorCode) record.routeErrorCode = route.errorCode
        },
      }
      response = transport ? await doFetch(url, init, meta) : await doFetch(url, init)
      record.status = response.status
      text = await response.text()
      record.durationMs = Date.now() - startedAt
    } catch (error) {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onExternalAbort)
      record.durationMs = Date.now() - startedAt
      if (signal?.aborted) {
        record.error = 'aborted'
        const err = new Error('aborted')
        err.name = 'AbortError'
        err.code = 'ABORTED'
        err.attempts = attempts
        throw err
      }
      if (timedOut) {
        record.error = 'timeout'
        record.causeCode = 'TIMEOUT'
        record.errorCode = 'NETWORK_TIMEOUT'
        record.hint = networkHint('NETWORK_TIMEOUT', { via: record.via || '' })
        lastError = new TimeoutError(`${label || url} 超时（${timeoutMs}ms）`)
        lastError.attempts = attempts
        lastError.url = safeUrl
        lastError.errorCode = 'NETWORK_TIMEOUT'
        lastError.causeCode = 'TIMEOUT'
        lastError.hint = record.hint
        if (record.via) lastError.via = record.via
        if (record.proxyHost) lastError.proxyHost = record.proxyHost
        throw lastError
      }
      const cause = describeCause(error)
      const via = record.via || ''
      const errorCode = networkCode(error, { via, proxy: via === 'proxy' })
      const hint = error?.hint || networkHint(errorCode, { via })
      record.error = cause.rootMessage
      if (cause.causeCode) record.causeCode = cause.causeCode
      record.errorCode = errorCode
      record.hint = hint
      lastError = error instanceof Error ? error : new Error(String(error))
      if (attempt < retries && !isNonRetryableNetworkCode(errorCode)) {
        await sleep(retryBaseMs * 2 ** attempt)
        continue
      }
      const wrapped = new HttpError(0, `网络错误：${cause.rootMessage || lastError.message}`, { url: safeUrl, attempts })
      wrapped.code = 'NETWORK'
      wrapped.errorCode = errorCode
      wrapped.causeCode = cause.causeCode || errorCode
      wrapped.hint = hint
      if (via) wrapped.via = via
      if (record.proxyHost) wrapped.proxyHost = record.proxyHost
      throw wrapped
    }
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onExternalAbort)
    if (response.ok) {
      return { status: response.status, text, headers: response.headers, url: safeUrl, attempts }
    }
    const antiBot = looksLikeAntiBot(text)
    const err = new HttpError(response.status, antiBot ? `${label || '请求'} 返回 HTTP ${response.status}（疑似反自动化校验页）` : `${label || '请求'} 返回 HTTP ${response.status}`, { url: safeUrl, body: text, antiBot, attempts })
    record.error = `HTTP_${response.status}${antiBot ? '_ANTIBOT' : ''}`
    if (response.status === 407 && record.via === 'proxy') {
      record.errorCode = 'PROXY_AUTH'
      record.hint = networkHint('PROXY_AUTH', { via: 'proxy' })
      err.errorCode = 'PROXY_AUTH'
      err.hint = record.hint
      err.via = record.via
      if (record.proxyHost) err.proxyHost = record.proxyHost
    }
    if (antiBot || !RETRYABLE_STATUS.has(response.status) || attempt >= retries) throw err
    lastError = err
    let delay = retryBaseMs * 2 ** attempt
    const retryAfter = response.headers?.get?.('retry-after')
    if (retryAfter) {
      const sec = Number(retryAfter)
      if (Number.isFinite(sec) && sec > 0) delay = Math.min(5000, sec * 1000)
    }
    await sleep(delay)
  }
  throw lastError || new HttpError(0, 'request failed', { url, attempts })
}

export function defaultUserAgent() {
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
}
