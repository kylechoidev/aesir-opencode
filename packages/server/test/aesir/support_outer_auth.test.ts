import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Effect } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createAesirStaticRouter } from '../../src/aesir/router.ts'

const INDEX_HTML =
  '<!doctype html><html><head><title>Synthetic SPA</title></head><body>synthetic-spa-index</body></html>'
const SENTINEL_BODY = 'sentinel-downstream'
const SENTINEL_HEADER = 'downstream'
type Method = 'GET' | 'HEAD' | 'POST'
const NEIGHBORING_DELEGATED_PATHS: readonly string[] = [
  '/auth/callback',
  '/api',
  '/api/projects',
  '/ssh',
  '/ssh/session',
  '/openapi.json',
  '/aesir',
  '/aesir/health',
]

describe('createAesirStaticRouter outer delegation', () => {
  let uiDir = ''

  const downstream = Effect.suspend(() =>
    Effect.succeed(
      HttpServerResponse.raw(new TextEncoder().encode(SENTINEL_BODY), {
        status: 200,
        headers: { 'x-sentinel': SENTINEL_HEADER },
        contentType: 'text/plain',
      }),
    ),
  )

  const request = async (pathname: string, method: Method = 'GET'): Promise<Response> => {
    const app = createAesirStaticRouter({ uiDir })(downstream)
    const webRequest = new Request(new URL(pathname, 'http://localhost'), { method })
    return Effect.runPromise(
      app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(webRequest)),
        Effect.scoped,
        Effect.map(HttpServerResponse.toWeb),
      ),
    )
  }

  beforeEach(async () => {
    uiDir = await mkdtemp(path.join(tmpdir(), 'aesir-outer-auth-delegation-'))
    await writeFile(path.join(uiDir, 'index.html'), INDEX_HTML, 'utf8')
  })

  afterEach(async () => {
    await rm(uiDir, { recursive: true, force: true })
    uiDir = ''
  })

  test('GET exact /auth delegates to the downstream app', async () => {
    const response = await request('/auth', 'GET')
    expect(response.status).toBe(200)
    expect(response.headers.get('x-sentinel')).toBe(SENTINEL_HEADER)
    expect(await response.text()).toBe(SENTINEL_BODY)
  })

  test('HEAD exact /auth delegates to the downstream app', async () => {
    const response = await request('/auth', 'HEAD')
    expect(response.status).toBe(200)
    expect(response.headers.get('x-sentinel')).toBe(SENTINEL_HEADER)
  })

  test('neighboring delegated routes stay downstream', async () => {
    for (const pathname of NEIGHBORING_DELEGATED_PATHS) {
      const response = await request(pathname, 'GET')
      expect(response.status).toBe(200)
      expect(response.headers.get('x-sentinel')).toBe(SENTINEL_HEADER)
      expect(await response.text()).toBe(SENTINEL_BODY)
    }
  })

  test('SPA fallback serves the synthetic index for extension-less paths', async () => {
    const response = await request('/some/client/route', 'GET')
    expect(response.status).toBe(200)
    expect(response.headers.get('x-sentinel')).toBeNull()
    expect(response.headers.get('content-type') ?? '').toContain('text/html')
    expect(await response.text()).toContain('synthetic-spa-index')
  })

  test('HEAD SPA fallback serves headers without a body', async () => {
    const response = await request('/some/client/route', 'HEAD')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type') ?? '').toContain('text/html')
    expect(await response.text()).toBe('')
  })

  test('unknown asset paths return 404 instead of the SPA', async () => {
    for (const pathname of ['/missing.png', '/assets/missing.js'] as const) {
      const response = await request(pathname, 'GET')
      expect(response.status).toBe(404)
      expect(await response.text()).not.toContain('synthetic-spa-index')
    }
  })

  test('non-GET/HEAD requests are not swallowed by the SPA', async () => {
    const response = await request('/some/client/route', 'POST')
    expect(response.status).toBe(200)
    expect(response.headers.get('x-sentinel')).toBe(SENTINEL_HEADER)
    expect(await response.text()).toBe(SENTINEL_BODY)
  })
})
