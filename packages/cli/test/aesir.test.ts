import { NodeFileSystem } from "@effect/platform-node"
import { ServerProcess } from "@opencode/server/process"
import { afterAll, describe, expect, test } from "bun:test"
import { Command } from "effect/cli"
import { Effect, Exit, Option } from "effect"
import { HttpServer } from "effect/http"
import { NodeServices } from "@effect/platform-node"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Commands } from "../src/commands/commands"
import {
  browserCommand,
  formatAesirReadyLine,
  resolveAesirLaunchOptions,
  resolveAesirUiDir,
} from "../src/services/aesir-assets"
import { it } from "../../core/test/lib/effect"

const root = await mkdtemp(path.join(tmpdir(), "opencode-aesir-"))
const uiRoot = path.join(root, "ui")
await mkdir(uiRoot, { recursive: true })
await writeFile(path.join(uiRoot, "index.html"), "<html><body>aesir-ui-marker</body></html>")
await writeFile(path.join(uiRoot, "app.js"), "console.log('aesir-app')")

afterAll(() => rm(root, { recursive: true, force: true }))

describe("aesir command flags", () => {
  test.each([
    { args: [] as string[], port: 0, hostname: "127.0.0.1", open: false, uiDir: undefined },
    { args: ["--port", "0"], port: 0, hostname: "127.0.0.1", open: false, uiDir: undefined },
    { args: ["--port", "4096"], port: 4096, hostname: "127.0.0.1", open: false, uiDir: undefined },
    {
      args: ["--hostname", "0.0.0.0", "--port", "8080", "--open", "--ui-dir", "/tmp/aesir-ui"],
      port: 8080,
      hostname: "0.0.0.0",
      open: true,
      uiDir: "/tmp/aesir-ui",
    },
  ])("aesir accepts flags: $args", async ({ args, port, hostname, open, uiDir }) => {
    const received: unknown[] = []
    const command = Commands.commands.aesir.spec.pipe(
      Command.withHandler((input) => Effect.sync(() => void received.push(input))),
    )
    await Effect.runPromise(Command.runWith(command, { version: "test" })(args).pipe(Effect.provide(NodeServices.layer)))
    expect(received).toHaveLength(1)
    const input = received[0] as {
      hostname: string
      port: number
      open: boolean
      uiDir: Option.Option<string>
    }
    expect(input.port).toBe(port)
    expect(input.hostname).toBe(hostname)
    expect(input.open).toBe(open)
    expect(Option.getOrUndefined(input.uiDir)).toBe(uiDir)
  })

  test.each([{ args: ["--port", "65536"] }, { args: ["--port", "99999"] }, { args: ["--port=-1"] }])(
    "aesir rejects an out-of-range port flag: $args",
    async ({ args }) => {
      const received: unknown[] = []
      const command = Commands.commands.aesir.spec.pipe(
        Command.withHandler((input) => Effect.sync(() => void received.push(input.port))),
      )
      const result = await Effect.runPromise(
        Command.runWith(command, { version: "test", renderErrors: false })(args).pipe(
          Effect.exit,
          Effect.provide(NodeServices.layer),
        ),
      )
      expect(Exit.isFailure(result)).toBe(true)
      expect(received).toEqual([])
    },
  )
})

describe("aesir launch resolution", () => {
  test("launcher token becomes the password; AESIR_DATA_DIR wins", () => {
    const launch = resolveAesirLaunchOptions(
      {},
      { env: { AESIR_LAUNCHER_TOKEN: "tok123", AESIR_DATA_DIR: path.join(root, "data") } },
    )
    expect(launch).toMatchObject({
      hostname: "127.0.0.1",
      port: 0,
      open: false,
      token: "tok123",
      password: "tok123",
      dataDir: path.join(root, "data"),
    })
  })

  test("OPENCODE_PASSWORD is the fallback credential and a fresh one is generated otherwise", () => {
    const fromEnv = resolveAesirLaunchOptions({}, { env: { OPENCODE_PASSWORD: "pw" } })
    expect(fromEnv.password).toBe("pw")
    expect(fromEnv.token).toBeUndefined()
    const generated = resolveAesirLaunchOptions({}, { env: { HOME: root } })
    expect(generated.password.length).toBeGreaterThanOrEqual(32)
    expect(generated.dataDir.toLowerCase().replaceAll("-", "")).toContain("aesircontributor")
  })

  test("ui-dir flag wins over AESIR_UI_DIR; invalid explicit dirs resolve to undefined", async () => {
    const other = path.join(root, "other-ui")
    await mkdir(other, { recursive: true })
    await writeFile(path.join(other, "index.html"), "other")
    const context = { env: { AESIR_UI_DIR: other }, cwd: root }
    expect(resolveAesirUiDir(uiRoot, context)).toBe(uiRoot)
    expect(resolveAesirUiDir(undefined, context)).toBe(other)
    expect(resolveAesirUiDir(path.join(root, "missing"), context)).toBeUndefined()
  })

  test("bundled aesir-ui next to the executable is auto-detected", async () => {
    const bundle = path.join(root, "bundle")
    const bundled = path.join(bundle, "aesir-ui")
    await mkdir(bundled, { recursive: true })
    await writeFile(path.join(bundled, "index.html"), "bundled")
    expect(resolveAesirUiDir(undefined, { env: {}, execPath: path.join(bundle, "opencode"), cwd: root })).toBe(bundled)
  })

  test("dev-repo packages/aesir-ui relative to the module is auto-detected", async () => {
    const repo = path.join(root, "repo")
    const dev = path.join(repo, "packages", "aesir-ui")
    await mkdir(dev, { recursive: true })
    await writeFile(path.join(dev, "index.html"), "dev")
    expect(
      resolveAesirUiDir(undefined, {
        env: {},
        execPath: path.join(root, "elsewhere", "opencode"),
        moduleDir: path.join(repo, "packages", "cli", "src", "services"),
        cwd: root,
      }),
    ).toBe(dev)
  })

  test("ready line and browser commands match the launcher contract", () => {
    expect(formatAesirReadyLine("http://127.0.0.1:43117")).toBe("AESIR_READY http://127.0.0.1:43117")
    expect(browserCommand("http://127.0.0.1:43117", "win32")).toEqual({
      command: "rundll32",
      args: ["url.dll,FileProtocolHandler", "http://127.0.0.1:43117"],
    })
    expect(browserCommand("http://127.0.0.1:43117", "darwin")).toEqual({ command: "open", args: ["http://127.0.0.1:43117"] })
    expect(browserCommand("http://127.0.0.1:43117", "linux")).toEqual({
      command: "xdg-open",
      args: ["http://127.0.0.1:43117"],
    })
  })
})

describe("aesir mode wiring", () => {
  it.live("serves the Aesir SPA, /aesir/health and /aesir/shutdown while keeping /api behind stock auth", () =>
    Effect.gen(function* () {
      const token = "aesir-test-token"
      let shutdowns = 0
      let exits = 0
      const server = yield* ServerProcess.start<never, never>(
        {
          hostname: "127.0.0.1",
          port: 0,
          password: token,
          app: { version: "9.9.9-aesir-test" },
          database: { path: ":memory:" },
          models: { fetch: false },
          aesir: {
            token,
            uiDir: uiRoot,
            version: "9.9.9-aesir-test",
            onShutdown: () => {
              shutdowns += 1
            },
            requestExit: () => {
              exits += 1
            },
          },
        },
        undefined,
      )
      const origin = HttpServer.formatAddress(server.address)
      const get = (pathname: string, init?: RequestInit) => Effect.promise(() => fetch(new URL(pathname, origin), init))

      // SPA at /, pre-auth, exactly like the stock web shell.
      const home = yield* get("/")
      expect(home.status).toBe(200)
      expect(home.headers.get("www-authenticate")).toBeNull()
      expect(yield* Effect.promise(() => home.text())).toContain("aesir-ui-marker")

      const script = yield* get("/app.js")
      expect(script.status).toBe(200)
      expect(script.headers.get("content-type")).toContain("javascript")
      expect(yield* Effect.promise(() => script.text())).toContain("aesir-app")

      // SPA fallback for extension-less paths, 404 for asset-looking ones.
      expect((yield* get("/some/spa/route")).status).toBe(200)
      expect((yield* get("/missing.js")).status).toBe(404)

      // Health: unauthenticated liveness, readable with every launcher auth spelling.
      const health = yield* get("/aesir/health")
      expect(health.status).toBe(200)
      expect(yield* Effect.promise(() => health.json())).toEqual({ ok: true, version: "9.9.9-aesir-test" })
      expect(
        (yield* get("/aesir/health", { headers: { authorization: `Bearer ${token}` } })).status,
      ).toBe(200)
      expect(
        (yield* get("/aesir/health", { headers: { authorization: `Basic ${btoa(`opencode:${token}`)}` } })).status,
      ).toBe(200)
      expect((yield* get("/aesir/health", { method: "HEAD" })).status).toBe(200)

      // Unknown /aesir paths: 401 unauthenticated, 404 with the launcher credential.
      expect((yield* get("/aesir/unknown")).status).toBe(401)
      const missing = yield* get("/aesir/unknown", { headers: { authorization: `Bearer ${token}` } })
      expect(missing.status).toBe(404)
      yield* Effect.promise(() => missing.arrayBuffer())

      // The full controller surface delegates behind the same credential:
      // status snapshot, provider list, and the SSE feed (snapshot first).
      const status = yield* get("/aesir/status", { headers: { authorization: `Bearer ${token}` } })
      expect(status.status).toBe(200)
      expect(yield* Effect.promise(() => status.json())).toMatchObject({ setup: { stage: "idle" }, pool: {} })
      const providers = yield* get("/aesir/providers", {
        headers: { authorization: `Basic ${btoa(`opencode:${token}`)}` },
      })
      expect(providers.status).toBe(200)
      const providerBody = (yield* Effect.promise(() => providers.json())) as { providers: unknown[] }
      expect(providerBody.providers.length).toBeGreaterThan(0)

      const events = yield* get("/aesir/events", { headers: { authorization: `Bearer ${token}` } })
      expect(events.status).toBe(200)
      expect(events.headers.get("content-type")).toContain("text/event-stream")
      const reader = events.body!.getReader()
      const firstResult = yield* Effect.promise(() =>
        Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no SSE chunk")), 5_000)),
        ]),
      )
      const firstValue = firstResult.value
      if (!firstValue) throw new Error("first SSE chunk was empty")

      // F-02 regression: a client that asks for `identity` (Bun's fetch sends
      // no Accept-Encoding by default — the audit's hanging case) must
      // receive the initial snapshot immediately, never a buffer that only
      // flushes on stream close. Assert on the raw wire bytes.
      const assertSnapshot = (label: string, bytes: Uint8Array) => {
        expect(new TextDecoder().decode(bytes), label).toContain("snapshot")
      }
      assertSnapshot("default-encoding SSE", firstValue)
      const eventsIdentity = yield* get("/aesir/events", {
        headers: { authorization: `Bearer ${token}`, "accept-encoding": "identity" },
      })
      expect(eventsIdentity.status).toBe(200)
      const identityReader = eventsIdentity.body!.getReader()
      const identityFirst = yield* Effect.promise(() =>
        Promise.race([
          identityReader.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("no identity SSE chunk")), 5_000),
          ),
        ]),
      )
      if (!identityFirst.value) throw new Error("identity SSE chunk was empty")
      assertSnapshot("identity-encoding SSE", identityFirst.value)
      yield* Effect.promise(() => identityReader.cancel())
      yield* Effect.promise(() => reader.cancel())
      // Give the server a tick to release the SSE sockets so the shutdown
      // POST below isn't racing two half-open streams (keeps the whole
      // live test comfortably inside the runner's default timeout).
      yield* Effect.sleep("150 millis")

      // Shutdown requires the credential: none and wrong Bearer are both refused, hook untouched.
      expect((yield* get("/aesir/shutdown", { method: "POST" })).status).toBe(401)
      expect(
        (yield* get("/aesir/shutdown", { method: "POST", headers: { authorization: "Bearer wrong" } })).status,
      ).toBe(401)
      expect(shutdowns).toBe(0)

      const shutdown = yield* get("/aesir/shutdown", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-aesir-launcher-token": token },
      })
      expect(shutdown.status).toBe(200)
      expect(yield* Effect.promise(() => shutdown.json())).toEqual({ ok: true })
      expect(shutdowns).toBe(1)
      // Exit is deferred until after the response, never synchronous with it.
      expect(exits).toBe(0)
      yield* Effect.sleep("300 millis")
      expect(exits).toBe(1)

      // The launcher's Basic fallback spelling works too. Controller shutdown
      // is idempotent: a repeat POST is still a 200, the hook runs only once.
      const basicShutdown = yield* get("/aesir/shutdown", {
        method: "POST",
        headers: { authorization: `Basic ${btoa(`opencode:${token}`)}` },
      })
      expect(basicShutdown.status).toBe(200)
      expect(shutdowns).toBe(1)

      // GET on the shutdown route is not a shutdown.
      expect((yield* get("/aesir/shutdown")).status).toBe(405)
      expect(shutdowns).toBe(1)

      // Normal API auth is untouched by Aesir mode.
      expect((yield* get("/api/info")).status).toBe(401)
      const info = yield* get("/api/info", {
        headers: { authorization: `Basic ${btoa(`opencode:${token}`)}` },
      })
      expect(info.status).toBe(200)
      expect(yield* Effect.promise(() => info.json())).toMatchObject({ version: "9.9.9-aesir-test" })
    }).pipe(Effect.provide(NodeFileSystem.layer)),
    30_000,
  )

  it.live("without aesir options, /aesir/health stays behind stock auth (normal serve is unchanged)", () =>
    Effect.gen(function* () {
      const server = yield* ServerProcess.start<never, never>(
        {
          hostname: "127.0.0.1",
          port: 0,
          password: "secret",
          database: { path: ":memory:" },
          models: { fetch: false },
        },
        undefined,
      )
      const origin = HttpServer.formatAddress(server.address)
      const unauthenticated = yield* Effect.promise(() => fetch(new URL("/aesir/health", origin)))
      expect(unauthenticated.status).toBe(401)
      yield* Effect.promise(() => unauthenticated.arrayBuffer())
      const authenticated = yield* Effect.promise(() =>
        fetch(new URL("/aesir/health", origin), {
          headers: { authorization: `Basic ${btoa("opencode:secret")}` },
        }),
      )
      // No Aesir router mounted: the stock router 404s the unknown path once authenticated.
      expect(authenticated.status).toBe(404)
      yield* Effect.promise(() => authenticated.arrayBuffer())
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  )
})
