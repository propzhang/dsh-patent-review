/**
 * Fetch with per-attempt timeout, bounded retry with backoff, and a per-source
 * rate limiter. Every real attempt is reported through `onAttempt` so the
 * review can build an outbound audit trail; strict mode never reaches here.
 */

import { sleep } from './util.js'

export class HttpError extends Error {
  constructor(status, message, { url, body } = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = status === 429 ? 'HTTP_429' : status >= 500 ? 'HTTP_5XX' : `HTTP_${status}`
    this.url = url
    this.bodyPreview = body ? String(body).slice(0, 300) : ''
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
  } = options
  const safeUrl = sanitizeUrl ? sanitizeUrl(url) : url
  const doFetch = fetchImpl || globalThis.fetch
  if (typeof doFetch !== 'function') throw new HttpError(0, '当前环境没有可用的 fetch 实现')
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
    try {
      try {
        onAttempt?.({ url: safeUrl, method, at: new Date().toISOString(), attempt: attempt + 1, label })
      } catch {}
      response = await doFetch(url, { method, headers, body, signal: controller.signal, redirect: 'follow' })
      text = await response.text()
    } catch (error) {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onExternalAbort)
      if (signal?.aborted) {
        const err = new Error('aborted')
        err.name = 'AbortError'
        err.code = 'ABORTED'
        throw err
      }
      if (timedOut) {
        lastError = new TimeoutError(`${label || url} 超时（${timeoutMs}ms）`)
        throw lastError
      }
      lastError = error instanceof Error ? error : new Error(String(error))
      if (attempt < retries) {
        await sleep(retryBaseMs * 2 ** attempt)
        continue
      }
      const wrapped = new HttpError(0, `网络错误：${lastError.message}`, { url: safeUrl })
      wrapped.code = 'NETWORK'
      throw wrapped
    }
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onExternalAbort)
    if (response.ok) {
      return { status: response.status, text, headers: response.headers, url: safeUrl }
    }
    const err = new HttpError(response.status, `${label || '请求'} 返回 HTTP ${response.status}`, { url: safeUrl, body: text })
    if (!RETRYABLE_STATUS.has(response.status) || attempt >= retries) throw err
    lastError = err
    let delay = retryBaseMs * 2 ** attempt
    const retryAfter = response.headers?.get?.('retry-after')
    if (retryAfter) {
      const sec = Number(retryAfter)
      if (Number.isFinite(sec) && sec > 0) delay = Math.min(5000, sec * 1000)
    }
    await sleep(delay)
  }
  throw lastError || new HttpError(0, 'request failed', { url })
}

export function defaultUserAgent() {
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
}
