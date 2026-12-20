/**
 * Aesir contributor mode for the listener in `process.ts`.
 *
 * Two composable Transforms, mounted only when `ServerOptions.aesir` is set
 * (normal `opencode serve` never sees them):
 *
 * - {@link createAesirRouter} — the `/aesir/*` routes. `GET /aesir/health`
 *   is unauthenticated liveness; everything else requires the launcher
 *   credential: `Authorization: Bearer <AESIR_LAUNCHER_TOKEN>`, the
 *   `X-Aesir-Launcher-Token` header the launcher also sends, or the stock
 *   Basic `opencode:<password>` (which the launcher falls back to on
 *   401/403, plus the pairing-session cookie via `authorizedRequest`).
 *   `POST /aesir/shutdown` runs the controller shutdown (give up active
 *   claims, then the embedder's `onShutdown`), flushes its 200, then
 *   triggers `requestExit` on a short delay so the response always reaches
 *   the launcher before the process begins exiting. Every other
 *   authenticated `/aesir/*` path delegates to the full controller router
 *   in `./routes.ts` (mounted by the sibling `createAesirRouter(controller)`
 *   Hono app), adapted web↔Effect below.
 * - {@link createAesirStaticRouter} — the Aesir SPA at `/` from `uiDir`
 *   (`AESIR_UI_DIR` when unset). `/api`, `/auth`, `/openapi.json` and
 *   `/aesir/*` always delegate to the app untouched.
 *
 * Contract owned by `aesir-launcher/src/server.rs`: ready line is printed
 * by the CLI, health is polled with Bearer-then-Basic, shutdown is POSTed
 * with a 6 s budget and any failure there is non-fatal to the launcher.
 */

import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option, Stream, type Scope } from "effect"
import { HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Hono } from "hono"
import { createHash, timingSafeEqual } from "node:crypto"
import { readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { ServerAuth } from "../auth"
import { AUTH_TOKEN_QUERY, authorizedRequest } from "../middleware/authorization"
import {
  AESIR_SESSION_COOKIE,
  AesirController,
  createAesirRouter as createAesirControllerRouter,
  type HybridPoolFactory,
} from "./routes"
import type { OpenCodeSessionDriverOptions } from "./hybrid_pool"

export interface AesirRouterOptions {
  /** Per-run launcher token (`AESIR_LAUNCHER_TOKEN`); defaults to the env var. */
  readonly token?: string
  /** Server password for the stock Basic credential; `process.ts` fills this in. */
  readonly password?: string
  /** Version reported by `/aesir/health`; `process.ts` fills this in from the app options. */
  readonly version?: string
  /** Aesir data directory (`AESIR_DATA_DIR`); surfaced for future routes, not read here. */
  readonly dataDir?: string
  /** Directory holding the Aesir SPA; defaults to `AESIR_UI_DIR`. Unset/invalid disables static serving. */
  readonly uiDir?: string
  /**
   * Cleanup run (and awaited, errors swallowed) before the shutdown 200,
   * after the controller has given up active claims. Wired by the embedder;
   * handed through to the controller as its own `onShutdown`.
   */
  readonly onShutdown?: () => void | Promise<void>
  /**
   * Begin process exit after the shutdown response. `process.ts` defaults
   * this to opening its shutdown latch; embedders may supply their own.
   * Always invoked on a short delay, after the 200 has been handed back.
   */
  readonly requestExit?: () => void | Promise<void>
  /**
   * Live server wiring for Start Helping: base URL of THIS server. When set,
   * `POST /aesir/worker/start` builds the real hybrid pool with
   * `OpenCodeSessionDriver` against this server (`process.ts` always sets
   * it from the bound address). Unset keeps the controller's stub fallback.
   */
  readonly opencodeBaseUrl?: string
  /** OpenCode config dir for the provider-key sync on start (host/tests). */
  readonly openCodeConfigDir?: string
  /** Test seam: replace the default real-pool factory (fake SessionDriver). */
  readonly poolFactory?: HybridPoolFactory
  /** Test seam: extra `OpenCodeSessionDriver` options. */
  readonly sessionDriverOptions?: OpenCodeSessionDriverOptions
  /** Test seam: extra pool options forwarded to the default real-pool factory. */
  readonly hybridPoolOptions?: Record<string, unknown>
  /** Test seam: coordinator client override (fake coordinator in live tests). */
  readonly coordClient?: unknown
  /** Test seam: workspace override for the controller/pool. */
  readonly workspace?: string
  /** Test seam: setup-runner override (skips real kit/toolchain install). */
  readonly runSetupFn?: (gameDir: string | undefined, onProgress: (info: never) => void) => Promise<void>
  /** Test seam: game verification override. */
  readonly verifyFn?: (folder: string) => Promise<never>
}

type App = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  HttpServerRequest.HttpServerRequest | Scope.Scope
>

const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store" } as const

// Same policy the stock web UI ships (packages/cli/src/services/web-ui.ts):
// external scripts/styles only, same-origin page, fetches/SSE unrestricted.
const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: https: blob:; font-src 'self' data:; media-src 'self' data: blob:; " +
  "connect-src * data: blob:; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'self' blob:"

/** How long the shutdown 200 gets to reach the launcher before exit begins. */
const SHUTDOWN_EXIT_DELAY_MS = 150
/**
 * PROC-01: total budget for the shutdown cleanup await (claim giveups +
 * embedder hook) before the 200 is flushed anyway. Inside the launcher's
 * 6 s POST budget; the pool's own stop is ~4 s, this is the hard ceiling.
 */
const SHUTDOWN_CLEANUP_TIMEOUT_MS = 4_500
/** Delegated request-body cap (authenticated loopback; trivial to enforce). */
const MAX_DELEGATED_BODY_BYTES = 1024 * 1024

function nonEmpty(value: string | undefined) {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function secretsOf(options: AesirRouterOptions) {
  const token = nonEmpty(options.token) ?? nonEmpty(process.env.AESIR_LAUNCHER_TOKEN)
  const password = nonEmpty(options.password)
  return [...new Set([token, password].filter((secret): secret is string => secret !== undefined))]
}

function secretEqual(actual: string, expected: string) {
  if (!actual || !expected) return false
  return timingSafeEqual(createHash("sha256").update(actual).digest(), createHash("sha256").update(expected).digest())
}

/**
 * The launcher credential, any spelling: Bearer token (or password),
 * `X-Aesir-Launcher-Token`, the HttpOnly session cookie minted by the
 * initial `GET /` bootstrap (F-01: this is what makes same-origin
 * `fetch()` AND `EventSource` authenticate), and the stock Basic header /
 * pairing-session cookie checked by `authorizedRequest` against the server
 * password.
 *
 * Fail-closed (P0-2): with no secret configured at all, nothing authorizes.
 * Standalone mode always configures a per-run token/password (see
 * aesir-assets.ts), so an empty secret set means a misconfigured host.
 *
 * `?token=` is a standalone-bootstrap spelling ONLY on the initial document
 * navigation (`GET /` without an `/aesir/` prefix): the static router uses
 * it to mint the session cookie. On `/aesir/*` API paths it is refused
 * here (AUTH-02) — the inner guard refuses it too, but we must not let the
 * outer check wave it through first.
 *
 * `?auth_token=` (the stock query spelling, which `authorizedRequest` would
 * otherwise honour on any path) is refused on every `/aesir/*` path (R3
 * P1): the UI never needs it, and a base64 password in a URL leaks into
 * logs, history and referrers. An `/aesir/*` request carrying it is denied
 * outright, even alongside an otherwise valid credential.
 */
function authorized(request: HttpServerRequest.HttpServerRequest, options: AesirRouterOptions) {
  return Effect.gen(function* () {
    const parsed = requestURL(request)
    // An unparseable URL is treated as an API path: no query credential of
    // any spelling is honoured for it.
    const apiPath = parsed === undefined || parsed.pathname === "/aesir" || parsed.pathname.startsWith("/aesir/")
    if (apiPath && (parsed === undefined || parsed.searchParams.has(AUTH_TOKEN_QUERY))) return false
    const secrets = secretsOf(options)
    if (secrets.length > 0) {
      const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1]?.trim()
      const cookie = request.cookies[AESIR_SESSION_COOKIE]
      // Standalone bootstrap (F-05): the one-time `?token=` on the initial
      // navigation URL. Accepted only for the document load (no `/aesir/`
      // prefix, GET/HEAD) so it can mint the HttpOnly cookie; API paths
      // refuse it even here (AUTH-02). Compared hashed/constant-time.
      const isDocumentLoad = !apiPath && (request.method === "GET" || request.method === "HEAD")
      const queryToken = isDocumentLoad ? (parsed?.searchParams.get("token") ?? undefined) : undefined
      const presented = [bearer, request.headers["x-aesir-launcher-token"], cookie, queryToken]
      if (
        presented.some(
          (value) => value !== undefined && value !== "" && secrets.some((secret) => secretEqual(value, secret)),
        )
      )
        return true
    }
    const password = nonEmpty(options.password)
    if (password === undefined) return false
    return yield* authorizedRequest(
      request,
      ServerAuth.Config.of({ password: Option.some(password), username: "opencode" }),
    )
  })
}

/**
 * The session cookie an authorized initial navigation receives (F-01):
 * HttpOnly so page JS can never read the credential, SameSite=Strict so it
 * is never sent cross-site, scoped to `/aesir/` so the stock API and other
 * cookies on this host are untouched. Max-Age matches the stock session
 * cookie lifetime.
 */
function sessionCookieHeader(secret: string): string {
  return `${AESIR_SESSION_COOKIE}=${encodeURIComponent(secret)}; HttpOnly; Path=/aesir/; SameSite=Strict; Max-Age=${ServerAuth.SESSION_COOKIE_SECONDS}`
}

function json(body: unknown, status = 200) {
  return HttpServerResponse.jsonUnsafe(body, { status, headers: JSON_HEADERS })
}

function unauthorized() {
  return HttpServerResponse.jsonUnsafe(
    { ok: false, error: "unauthorized" },
    { status: 401, headers: { ...JSON_HEADERS, "www-authenticate": 'Basic realm="Secure Area"' } },
  )
}

function methodNotAllowed(allow: string) {
  return HttpServerResponse.jsonUnsafe(
    { ok: false, error: "method_not_allowed" },
    { status: 405, headers: { ...JSON_HEADERS, allow } },
  )
}

function requestURL(request: HttpServerRequest.HttpServerRequest) {
  if (request.url.startsWith("//")) return undefined
  return URL.parse(request.url, "http://localhost") ?? undefined
}

function isRouteNotFound(error: unknown) {
  return error instanceof HttpServerError.HttpServerError && error.reason._tag === "RouteNotFound"
}

/** Delegate to the app, mapping its RouteNotFound to a clean 404 like the web UI transform. */
function delegate(app: App) {
  return app.pipe(Effect.catchIf(isRouteNotFound, () => Effect.succeed(HttpServerResponse.empty({ status: 404 }))))
}

function resolveUiDir(options: AesirRouterOptions) {
  const value = nonEmpty(options.uiDir) ?? nonEmpty(process.env.AESIR_UI_DIR)
  return value === undefined ? undefined : path.resolve(value)
}

/**
 * Adapt one web-standard call into the sibling Hono controller router
 * (`./routes.ts`, mounted at `/aesir`). The caller has already authorized
 * the request in every launcher spelling (Bearer / `X-Aesir-Launcher-Token`
 * / Basic / session cookie); when a token is configured it is re-presented
 * as Bearer so the controller router's own guard agrees. Streaming
 * responses (the `/aesir/events` SSE feed) pass through as a raw web
 * stream; everything else is buffered.
 */
const delegateToController = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  options: AesirRouterOptions,
  host: Hono,
) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) headers.set(name, value)
  // Re-present the credential the outer router validated (any spelling:
  // token, password, session cookie) so the controller router's own
  // fail-closed guard agrees (P0-2). secretsOf() order is [token, password],
  // and the controller is constructed with the first secret as its token.
  const rePresented = secretsOf(options)[0]
  if (rePresented !== undefined) headers.set("authorization", `Bearer ${rePresented}`)
  let body: Buffer<ArrayBuffer> | undefined
  if (request.method !== "GET" && request.method !== "HEAD") {
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    yield* Stream.runForEachWhile(request.stream, (chunk) =>
      Effect.sync(() => {
        totalBytes += chunk.byteLength
        if (totalBytes > MAX_DELEGATED_BODY_BYTES) return false
        if (chunk.byteLength > 0) chunks.push(chunk)
        return true
      }),
    )
    if (totalBytes > MAX_DELEGATED_BODY_BYTES) {
      return HttpServerResponse.jsonUnsafe(
        { ok: false, error: "request_too_large" },
        { status: 413, headers: JSON_HEADERS },
      )
    }
    body = Buffer.concat(chunks, totalBytes)
  }
  const webRequest = new Request(`http://localhost${request.url}`, {
    method: request.method,
    headers,
    body: body !== undefined && body.length > 0 ? body : undefined,
  })
  const webResponse = yield* Effect.promise(async () => host.fetch(webRequest))
  const responseHeaders: Record<string, string> = {}
  webResponse.headers.forEach((value, name) => {
    responseHeaders[name] = value
  })
  const streaming = webResponse.body !== null && (responseHeaders["content-type"] ?? "").includes("text/event-stream")
  // F-02: proxy the web Response wholesale via fromWeb instead of hand-copying
  // headers into a fresh raw response. The manual copy built headers as a
  // plain record; Effect 4.2's NodeHttpServer then read response.cookies off
  // that malformed object (500: `self.cookies.map is not a function`) and the
  // client saw ECONNRESET with zero bytes. fromWeb preserves status,
  // headers, cookies, and the live stream body exactly.
  if (streaming) return HttpServerResponse.fromWeb(webResponse)
  const bytes = new Uint8Array(yield* Effect.promise(() => webResponse.arrayBuffer()))
  return HttpServerResponse.raw(bytes, { status: webResponse.status, headers: responseHeaders })
})

/**
 * Mount the `/aesir/*` routes in front of `app`. Health and shutdown are
 * answered here (launcher contract: unauthenticated liveness, credentialed
 * shutdown that gives up claims via the controller, flushes, then exits);
 * every other authenticated `/aesir/*` path delegates to the full
 * controller router in `./routes.ts`. Paths outside `/aesir` delegate to
 * `app` untouched, so composing this around the stock app (or the web UI
 * transform) cannot change non-Aesir behaviour.
 */
export function createAesirRouter(options: AesirRouterOptions = {}) {
  let controller: AesirController | undefined
  let host: Hono | undefined
  const ensureController = () => {
    try {
      controller ??= new AesirController({
        dataDir: options.dataDir,
        uiDir: resolveUiDir(options),
        version: options.version,
        onShutdown: options.onShutdown,
        poolFactory: options.poolFactory,
        opencodeBaseUrl: options.opencodeBaseUrl,
        openCodeConfigDir: options.openCodeConfigDir,
        opencodePassword: nonEmpty(options.password),
        // P0-2: the Hono guard's expected token = first configured secret,
        // so it agrees with this router's authorized() decision (token ??
        // password ?? env). Empty when nothing is configured → fail closed.
        launcherToken: secretsOf(options)[0],
        coordClient: options.coordClient as never,
        workspace: options.workspace,
        runSetupFn: options.runSetupFn as never,
        verifyFn: options.verifyFn as never,
        hybridPoolOptions: {
          ...(options.hybridPoolOptions ?? {}),
          // Top-level `sessionDriverOptions` wins only when actually set;
          // otherwise preserve a nested one from `hybridPoolOptions`
          // (an explicit `undefined` here would clobber it).
          ...(options.sessionDriverOptions !== undefined
            ? { sessionDriverOptions: options.sessionDriverOptions }
            : {}),
          opencodePassword: nonEmpty(options.password),
          opencodeBaseUrl: options.opencodeBaseUrl,
        },
      })
    } catch {
      return undefined
    }
    return controller
  }
  const ensureHost = () => {
    const ensured = ensureController()
    if (ensured === undefined) return undefined
    host ??= new Hono().route("/aesir", createAesirControllerRouter(ensured))
    return host
  }

  const handle = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
    const url = requestURL(request)
    if (url === undefined) return undefined
    const pathname = url.pathname

    if (pathname === "/aesir/health") {
      if (request.method === "HEAD")
        return HttpServerResponse.empty({ status: 200, headers: JSON_HEADERS })
      if (request.method !== "GET") return methodNotAllowed("GET, HEAD")
      return json({ ok: true, version: options.version ?? "unknown" })
    }

    if (pathname === "/aesir/shutdown") {
      if (request.method !== "POST") return methodNotAllowed("POST")
      if (!(yield* authorized(request, options))) return unauthorized()
      // Claim cleanup first (bounded and failure-tolerant: a wedged pool must
      // never wedge shutdown): the controller gives up active claims and
      // then runs the embedder's onShutdown hook, all inside a hard time
      // budget (PROC-01) so the 200 always flushes within the launcher's 6 s.
      // Then flush the 200, then exit on a delay.
      const ensured = ensureController()
      // Effect 4.1 has no `Effect.timeoutTo`; use timeoutOrElse (the 3.x/4.x
      // spelling): run cleanup, and on timeout log + continue to the flush.
      yield* Effect.promise(async () => {
        if (ensured !== undefined) await ensured.shutdown()
        else await options.onShutdown?.()
      }).pipe(
        Effect.timeoutOrElse({
          duration: `${SHUTDOWN_CLEANUP_TIMEOUT_MS} millis`,
          orElse: () =>
            Effect.logWarning(`aesir shutdown cleanup exceeded ${SHUTDOWN_CLEANUP_TIMEOUT_MS}ms budget; flushing anyway`),
        }),
        Effect.catchCause((cause) => Effect.logWarning("aesir shutdown cleanup failed", { cause })),
      )
      if (options.requestExit !== undefined) {
        const requestExit = options.requestExit
        // Deferred past the response flush: exiting synchronously here would
        // race the 200 the launcher is waiting on. A plain timer (not a fiber)
        // so nothing about the request scope can cancel the exit.
        setTimeout(() => {
          Effect.runFork(
            Effect.promise(() => Promise.resolve(requestExit())).pipe(
              Effect.catchCause((cause) => Effect.logWarning("aesir shutdown exit failed", { cause })),
            ),
          )
        }, SHUTDOWN_EXIT_DELAY_MS)
      }
      return json({ ok: true })
    }

    if (pathname === "/aesir" || pathname.startsWith("/aesir/")) {
      if (!(yield* authorized(request, options))) return unauthorized()
      const ensuredHost = ensureHost()
      if (ensuredHost === undefined) return json({ ok: false, error: "not_found", path: pathname }, 404)
      return yield* delegateToController(request, options, ensuredHost).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("aesir controller delegation failed", { cause }).pipe(
            Effect.as(json({ ok: false, error: "internal" }, 500)),
          ),
        ),
      )
    }

    return undefined
  })

  return (app: App): App =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const response = yield* handle(request)
      if (response !== undefined) return response
      return yield* app
    })
}

function staticResponse(name: string, body: Uint8Array, head: boolean, extraHeaders: Record<string, string> = {}) {
  const html = name === "index.html"
  const headers = {
    "content-type": FSUtil.mimeType(name),
    "cache-control": html ? "no-cache" : "public, max-age=3600",
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  }
  return head
    ? HttpServerResponse.empty({ status: 200, headers })
    : HttpServerResponse.raw(body, { headers, contentType: headers["content-type"] })
}

/**
 * Read a static file with symlink containment (STATIC-01): the real path
 * must stay inside the real UI root, so a planted symlink can never escape
 * to serve files outside `uiDir`.
 */
function readStaticFile(filePath: string, uiDir: string) {
  return Effect.option(
    Effect.gen(function* () {
      const info = yield* Effect.tryPromise(() => stat(filePath))
      if (!info.isFile()) return yield* Effect.fail(new Error("not a file"))
      const realFile = yield* Effect.tryPromise(() => realpath(filePath))
      const realRoot = yield* Effect.tryPromise(() => realpath(uiDir))
      if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep))
        return yield* Effect.fail(new Error("static path escapes uiDir"))
      return yield* Effect.tryPromise(() => readFile(filePath))
    }),
  )
}

/**
 * Serve the Aesir SPA at `/` from `options.uiDir` (or `AESIR_UI_DIR`).
 * `/api`, `/auth`, `/openapi.json` and `/aesir/*` always delegate; with no
 * UI directory configured this is the identity transform. Unknown
 * extension-less paths fall back to `index.html` (SPA routing), while
 * asset-looking paths 404 instead of answering HTML.
 *
 * F-01 cookie bootstrap: the initial authorized navigation (the launcher's
 * header-carrying document load, or the standalone `--open` URL) sets the
 * HttpOnly `aesir_launcher_token` session cookie for `/aesir/*`. From then
 * on the page's own `fetch()` calls AND its `EventSource("/aesir/events")`
 * authenticate via that cookie — no WebView2 header injection required.
 * Static assets stay readable pre-auth (an unauthenticated shell is useless
 * without API access, and the UI files contain no secrets), but
 * symlink-escaping paths are blocked (STATIC-01).
 */
export function createAesirStaticRouter(options: AesirRouterOptions = {}) {
  const uiDir = resolveUiDir(options)
  return (app: App): App => {
    if (uiDir === undefined) return app
    return Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = requestURL(request)
      if (
        url === undefined ||
        url.pathname === "/api" ||
        url.pathname.startsWith("/api/") ||
        url.pathname.startsWith("/auth/") ||
        url.pathname === "/ssh" ||
        url.pathname.startsWith("/ssh/") ||
        url.pathname === "/openapi.json" ||
        url.pathname === "/aesir" ||
        url.pathname.startsWith("/aesir/")
      )
        return yield* delegate(app)
      // Non-reads keep stock behaviour (the app answers 404/405); the SPA is GET/HEAD only.
      if (request.method !== "GET" && request.method !== "HEAD") return yield* delegate(app)

      let decoded: string
      try {
        decoded = decodeURIComponent(url.pathname)
      } catch {
        return HttpServerResponse.empty({ status: 404, headers: { "cache-control": "no-store" } })
      }
      const relative = decoded.replace(/^\/+/, "") || "index.html"
      const resolved = path.resolve(uiDir, relative)
      if (resolved !== uiDir && !resolved.startsWith(uiDir + path.sep))
        return HttpServerResponse.empty({ status: 404, headers: { "cache-control": "no-store" } })

      // Authorized initial navigation → mint the session cookie (only the
      // document load, never asset subresources).
      const isDocument = relative === "index.html" || path.extname(relative) === ""
      let cookieHeaders: Record<string, string> = {}
      if (isDocument && (yield* authorized(request, options))) {
        const secrets = secretsOf(options)
        const secret = secrets[0]
        if (secret !== undefined) cookieHeaders = { "set-cookie": sessionCookieHeader(secret) }
      }

      const head = request.method === "HEAD"
      const file = yield* readStaticFile(resolved, uiDir)
      if (Option.isSome(file)) return staticResponse(relative, file.value, head, cookieHeaders)
      // A directory (or the root) resolves to the SPA entry point.
      if (isDocument) {
        const index = yield* readStaticFile(path.join(uiDir, "index.html"), uiDir)
        if (Option.isSome(index)) return staticResponse("index.html", index.value, head, cookieHeaders)
      }
      return HttpServerResponse.empty({ status: 404, headers: { "cache-control": "no-store" } })
    })
  }
}

/** Router outermost, then static: `/aesir/*` can never be swallowed by the SPA. */
export function createAesirTransform(options: AesirRouterOptions = {}) {
  return (app: App): App => createAesirRouter(options)(createAesirStaticRouter(options)(app))
}
