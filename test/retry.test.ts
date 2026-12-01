import {createRequester, type FetchFunction, type RequestOptions, TimeoutError} from 'get-it'
import {retry} from 'get-it/middleware'
import {describe, expect, it} from 'vitest'

import {getRetryDelay, isRetryableRequest} from '../src/middleware/retry'

const baseUrl = 'http://localhost:9980/req-test'

// Native fetch may retry connection resets internally, so inject the failures
// to make every attempt visible to the retry middleware in every runtime.
function createFailingFetch(failures = Infinity) {
  let attempts = 0
  const error = new TypeError('fetch failed')
  const fetch: FetchFunction = async () => {
    attempts++
    if (attempts <= failures) throw error
    return new Response(null, {status: 200})
  }
  return {
    fetch,
    error,
    get attempts() {
      return attempts
    },
  }
}

describe('retry middleware', {timeout: 15000}, () => {
  it('retries on network error and succeeds', async () => {
    const fake = createFailingFetch(1)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({retryDelay: () => 50})],
    })
    const res = await request('/fail')
    expect(res.status).toBe(200)
    expect(fake.attempts).toBe(2)
  })

  it('respects maxRetries', async () => {
    const fake = createFailingFetch()
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({maxRetries: 1, retryDelay: () => 10})],
    })
    await expect(request('/fail')).rejects.toBe(fake.error)
    expect(fake.attempts).toBe(2)
  })

  it('per-request maxRetries of 0 disables retries', async () => {
    const fake = createFailingFetch(1)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({maxRetries: 5, retryDelay: () => 10})],
    })
    await expect(request({url: '/fail', maxRetries: 0})).rejects.toBe(fake.error)
    expect(fake.attempts).toBe(1)
  })

  it('does not retry a request with a body and no method (sent as POST)', async () => {
    const fake = createFailingFetch(1)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({retryDelay: () => 10})],
    })
    await expect(request({url: '/fail', body: {hello: 'world'}})).rejects.toBe(fake.error)
    expect(fake.attempts).toBe(1)
  })

  it('per-request maxRetries below instance cap is honored', async () => {
    const fake = createFailingFetch()
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({maxRetries: 5, retryDelay: () => 10})],
    })
    await expect(request({url: '/fail', maxRetries: 1})).rejects.toBe(fake.error)
    expect(fake.attempts).toBe(2)
  })

  it('per-request maxRetries above instance cap is honored', async () => {
    const fake = createFailingFetch()
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({maxRetries: 1, retryDelay: () => 10})],
    })
    await expect(request({url: '/fail', maxRetries: 3})).rejects.toBe(fake.error)
    expect(fake.attempts).toBe(4)
  })

  it('falls back to construction config when no per-request maxRetries', async () => {
    const fake = createFailingFetch()
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({maxRetries: 2, retryDelay: () => 10})],
    })
    await expect(request('/fail')).rejects.toBe(fake.error)
    expect(fake.attempts).toBe(3)
  })

  it('does not retry HTTP errors by default', async () => {
    let attempts = 0
    const request = createRequester({
      base: baseUrl,
      middleware: [
        retry({retryDelay: () => 10}),
        async (opts, next) => {
          attempts++
          return next(opts)
        },
      ],
    })
    await expect(request('/status?code=500')).rejects.toMatchObject({
      name: 'HttpError',
      status: 500,
    })
    expect(attempts).toBe(1)
  })

  it('custom shouldRetry', async () => {
    const fake = createFailingFetch()
    const attemptsSeen: number[] = []
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [
        retry({
          retryDelay: () => 10,
          shouldRetry: (_error, attemptNumber) => {
            attemptsSeen.push(attemptNumber)
            return attemptNumber < 1
          },
        }),
      ],
    })
    await expect(request('/fail')).rejects.toBe(fake.error)
    expect(attemptsSeen).toEqual([0, 1])
    expect(fake.attempts).toBe(2)
  })

  it('waits for custom retry delays', async () => {
    const fake = createFailingFetch(3)
    const delays: number[] = []
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [
        retry({
          retryDelay: (attempt) => {
            const delay = 50 * (attempt + 1)
            delays.push(delay)
            return delay
          },
        }),
      ],
    })
    const start = Date.now()
    const res = await request('/fail')
    const elapsed = Date.now() - start
    expect(res.status).toBe(200)
    expect(delays).toEqual([50, 100, 150])
    expect(fake.attempts).toBe(4)
    // 50 + 100 + 150 = 300ms minimum
    expect(elapsed).toBeGreaterThanOrEqual(250)
  })

  it('aborts during retry sleep when signal is aborted', async () => {
    const fake = createFailingFetch()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    let delays = 0
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [
        retry({
          retryDelay: () => {
            delays++
            // Abort after retry has installed its sleep's abort listener.
            queueMicrotask(() => controller.abort(reason))
            return 5000
          },
        }),
      ],
    })

    await expect(request({url: '/fail', signal: controller.signal})).rejects.toBe(reason)
    expect(delays).toBe(1)
    expect(fake.attempts).toBe(1)
  })

  it('getRetryDelay returns exponential backoff with jitter', () => {
    const delay0 = getRetryDelay(0)
    expect(delay0).toBeGreaterThanOrEqual(100)
    expect(delay0).toBeLessThan(200)

    const delay2 = getRetryDelay(2)
    expect(delay2).toBeGreaterThanOrEqual(400)
    expect(delay2).toBeLessThan(500)
  })

  it('uses default retryDelay when none is provided', async () => {
    const fake = createFailingFetch(1)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({maxRetries: 1})],
    })
    const start = Date.now()
    const res = await request('/fail')
    const elapsed = Date.now() - start
    expect(res.status).toBe(200)
    expect(fake.attempts).toBe(2)
    expect(elapsed).toBeGreaterThanOrEqual(90)
  })

  it('rejects immediately when signal is already aborted', async () => {
    const fake = createFailingFetch()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    controller.abort(reason)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({retryDelay: () => 5000})],
    })
    await expect(request({url: '/fail', signal: controller.signal})).rejects.toBe(reason)
    expect(fake.attempts).toBe(1)
  })

  it('does not retry POST by default', async () => {
    const fake = createFailingFetch(1)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({retryDelay: () => 10})],
    })
    await expect(request({url: '/fail', method: 'POST', body: 'hello'})).rejects.toBe(fake.error)
    expect(fake.attempts).toBe(1)
  })

  it('retries HEAD requests on network error', async () => {
    const fake = createFailingFetch(1)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({retryDelay: () => 50})],
    })
    const res = await request({url: '/fail', method: 'HEAD'})
    expect(res.status).toBe(200)
    expect(fake.attempts).toBe(2)
  })

  it('retries when method is lowercase "get"', async () => {
    const fake = createFailingFetch(1)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({retryDelay: () => 50})],
    })
    const res = await request({url: '/fail', method: 'get'})
    expect(res.status).toBe(200)
    expect(fake.attempts).toBe(2)
  })

  it('does not retry lowercase "post"', async () => {
    const fake = createFailingFetch(1)
    const request = createRequester({
      base: baseUrl,
      fetch: fake.fetch,
      httpErrors: false,
      middleware: [retry({retryDelay: () => 10})],
    })
    await expect(request({url: '/fail', method: 'post', body: 'x'})).rejects.toBe(fake.error)
    expect(fake.attempts).toBe(1)
  })

  it('retries headers timeouts with a fresh timer per attempt', async () => {
    let attempts = 0
    const neverRespond: FetchFunction = (_url, init) =>
      new Promise((_resolve, reject) => {
        attempts++
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {once: true})
      })
    const request = createRequester({
      fetch: neverRespond,
      timeout: {headers: 50, total: false},
      middleware: [retry({maxRetries: 2, retryDelay: () => 10})],
    })
    await expect(request('http://localhost:9999/never')).rejects.toBeInstanceOf(TimeoutError)
    expect(attempts).toBe(3)
  })

  it('does not retry total-deadline timeouts', async () => {
    let attempts = 0
    const neverRespond: FetchFunction = (_url, init) =>
      new Promise((_resolve, reject) => {
        attempts++
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {once: true})
      })
    const request = createRequester({
      fetch: neverRespond,
      timeout: {total: 50},
      middleware: [retry({maxRetries: 2, retryDelay: () => 10})],
    })
    await expect(request('http://localhost:9999/never')).rejects.toThrow()
    expect(attempts).toBe(1)
  })

  describe('isRetryableRequest error filtering', () => {
    const getOpts = {url: 'http://example.com', method: 'GET'} satisfies RequestOptions

    it('retries transient network error codes', () => {
      for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND']) {
        const err = Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect failed'), {code}),
        })
        expect(isRetryableRequest(err, 0, getOpts)).toBe(true)
      }
    })

    it('does not retry non-transient error codes', () => {
      for (const code of ['EACCES', 'EPERM', 'ENOENT', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
        const err = Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect failed'), {code}),
        })
        expect(isRetryableRequest(err, 0, getOpts)).toBe(false)
      }
    })

    it('retries plain TypeError (browser network error)', () => {
      expect(isRetryableRequest(new TypeError('Failed to fetch'), 0, getOpts)).toBe(true)
    })

    it('does not retry HttpError', () => {
      const err = new Error('HTTP 500')
      err.name = 'HttpError'
      expect(isRetryableRequest(err, 0, getOpts)).toBe(false)
    })

    it('does not retry non-GET/HEAD methods', () => {
      const err = new TypeError('Failed to fetch')
      expect(isRetryableRequest(err, 0, {url: 'http://example.com', method: 'POST'})).toBe(false)
      expect(isRetryableRequest(err, 0, {url: 'http://example.com', method: 'PUT'})).toBe(false)
    })

    it('treats a request with a body and no method as POST', () => {
      const err = new TypeError('Failed to fetch')
      const url = 'http://example.com'
      expect(isRetryableRequest(err, 0, {url, body: {hello: 'world'}})).toBe(false)
      expect(isRetryableRequest(err, 0, {url, body: 'text'})).toBe(false)
      expect(isRetryableRequest(err, 0, {url})).toBe(true)
      expect(isRetryableRequest(err, 0, {url, body: null})).toBe(true)
    })

    it('retries error with code directly on error object', () => {
      const err = Object.assign(new TypeError('fetch failed'), {code: 'ECONNRESET'})
      expect(isRetryableRequest(err, 0, getOpts)).toBe(true)
    })

    it('does not retry platform timeout/abort errors, even when flagged retryable', () => {
      // workerd tags its AbortSignal.timeout() DOMException with `retryable: true`
      const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), {
        retryable: true,
      })
      timeoutErr.name = 'TimeoutError'
      expect(isRetryableRequest(timeoutErr, 0, getOpts)).toBe(false)

      const abortErr = new Error('The operation was aborted')
      abortErr.name = 'AbortError'
      expect(isRetryableRequest(abortErr, 0, getOpts)).toBe(false)
    })

    it('retries error flagged as retryable (Cloudflare Workers network error)', () => {
      const err = Object.assign(new Error('Network connection lost.'), {
        retryable: true,
        remote: true,
      })
      expect(isRetryableRequest(err, 0, getOpts)).toBe(true)
    })

    it('does not retry error flagged as non-retryable', () => {
      const err = Object.assign(new Error('internal error'), {retryable: false, remote: true})
      expect(isRetryableRequest(err, 0, getOpts)).toBe(false)
    })
  })
})
