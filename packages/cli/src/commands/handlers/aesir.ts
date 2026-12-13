import { Effect, Option } from "effect"
import { HttpServer } from "effect/http"
import { mkdirSync, writeSync } from "node:fs"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { databasePath } from "../../database-path"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_VERSION } from "../../version"
import {
  aesirBootstrapUrl,
  formatAesirReadyLine,
  openBrowser,
  resolveAesirLaunchOptions,
} from "../../services/aesir-assets"

/**
 * `opencode aesir` — the Aesir contributor server.
 *
 * Mirrors `serve` (`handlers/serve.ts` + `server-process.ts`) but always
 * binds an explicit port (default `0`, an ephemeral free port), mounts the
 * Aesir routes + SPA (`ServerOptions.aesir`), and prints exactly one stdout
 * line — `AESIR_READY http://127.0.0.1:<port>`, flushed synchronously — for
 * `AesirContributor.exe` to connect to. The options assembly below is
 * `server-process.ts` copied on purpose: keeping `server-process.ts`
 * untouched makes future upstream rebases conflict-free.
 *
 * Lifetime: `POST /aesir/shutdown` opens the server shutdown latch (after
 * its `onShutdown` cleanup), stdin EOF (the launcher lease pipe) also ends
 * the run, and SIGINT/SIGTERM interrupt this fiber the same way they do a
 * foreground `serve`. All three close the scope, which closes the listener
 * and interrupts sessions, and the process exits 0 on the shutdown path.
 */
export default Runtime.handler(
  Commands.commands.aesir,
  Effect.fnUntraced(function* (input) {
    const launch = resolveAesirLaunchOptions({
      hostname: input.hostname,
      port: input.port,
      open: input.open,
      uiDir: Option.getOrUndefined(input.uiDir),
    })
    // Keep the token/password out of the environment inherited by tools
    // (the `serve --stdio` precedent); consumers get explicit options.
    delete process.env.AESIR_LAUNCHER_TOKEN
    delete process.env.OPENCODE_PASSWORD
    delete process.env.OPENCODE_SERVER_PASSWORD

    yield* Effect.sync(() => {
      try {
        mkdirSync(launch.dataDir, { recursive: true })
      } catch (cause) {
        console.error(`aesir: could not create data dir ${launch.dataDir}: ${String(cause)}`)
      }
      if (launch.uiDir === undefined)
        console.error("aesir: no Aesir UI directory found (API-only mode); pass --ui-dir or set AESIR_UI_DIR")
    })

    const { start } = yield* Effect.promise(() => import("@opencode/server/process"))
    yield* Effect.scoped(
      Effect.gen(function* () {
        // `start` without a lifecycle returns once boot has completed, i.e.
        // the routes are ready to answer — safe to announce the URL.
        const bound = yield* start<never, never>({
          app: {
            name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
            version: OPENCODE_VERSION,
            channel: OPENCODE_CHANNEL,
          },
          hostname: launch.hostname,
          port: launch.port,
          password: launch.password,
          simulation: truthy(process.env.OPENCODE_SIMULATE),
          database: {
            // The Aesir DB lives under AESIR_DATA_DIR, isolated from any
            // background `serve` so the two never contend for one file.
            path: databasePath(launch.dataDir),
          },
          models: {
            url: process.env.OPENCODE_MODELS_URL,
            file: process.env.OPENCODE_MODELS_PATH,
            fetch: !truthy(process.env.OPENCODE_DISABLE_MODELS_FETCH),
          },
          config: {
            directory: process.env.OPENCODE_CONFIG_DIR,
            project: !truthy(
              process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
            ),
            claude: !(
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)
            ),
            file: process.env.OPENCODE_CONFIG,
            content: process.env.OPENCODE_CONFIG_CONTENT,
          },
          instructions: {
            claude: !(
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT)
            ),
          },
          windows: {
            gitbash: process.env.OPENCODE_GIT_BASH_PATH,
          },
          fs: {
            filewatcher: !truthy(
              process.env.OPENCODE_FILEWATCHER_DISABLE ?? process.env.OPENCODE_DISABLE_FILEWATCHER,
            ),
            fff:
              process.env.OPENCODE_DISABLE_FFF === undefined
                ? process.platform !== "win32"
                : !truthy(process.env.OPENCODE_DISABLE_FFF),
          },
          aesir: {
            token: launch.token,
            password: launch.password,
            version: OPENCODE_VERSION,
            dataDir: launch.dataDir,
            uiDir: launch.uiDir,
            openCodeConfigDir: process.env.OPENCODE_CONFIG_DIR?.trim() || undefined,
            // Start Helping runs the real hybrid pool by default: process.ts
            // fills opencodeBaseUrl (this server's bound address) + the
            // OpenCode config dir, and the router builds the pool with
            // OpenCodeSessionDriver + this password on POST /aesir/worker/start.
            // Shutdown cleanup (give up active claims) runs through the
            // controller before the shutdown 200 is flushed.
          },
        })
        const url = HttpServer.formatAddress(bound.address)
        yield* Effect.sync(() => {
          const line = formatAesirReadyLine(url)
          try {
            // Synchronous flush: the launcher's 30 s ready-line budget must
            // never depend on a buffered pipe draining.
            writeSync(1, line + "\n")
          } catch {
            console.log(line)
          }
          console.error(`aesir listening on ${url}`)
          // F-05 standalone: open the bootstrap URL so the first navigation
          // mints the HttpOnly session cookie and the UI works out of the
          // box. Launcher mode navigates with headers instead (no URL token).
          if (launch.open) {
            const openUrl =
              launch.standalone && launch.token ? aesirBootstrapUrl(url, launch.token) : url
            if (!openBrowser(openUrl)) console.error("aesir: could not open the system browser")
          }
        })
        // Shutdown latch (POST /aesir/shutdown), stdin EOF (launcher lease when
        // AESIR_LAUNCHER=1 and not disabled by AESIR_NO_STDIN_EXIT/AESIR_HEADLESS),
        // or fiber interruption (SIGINT/SIGTERM via runMain) — whichever first.
        // Headless Linux/Colab callers often spawn with stdin=/dev/null; do not
        // exit immediately on EOF unless the launcher lease is explicitly active.
        // PROC-02: stdin EOF and interruption must ALSO run claim giveup
        // (via the router's shutdown path) before the scope closes; racing
        // straight to scope-close would exit mid-giveup. The POST path
        // already ran controller.shutdown(), which is idempotent.
        const watchStdin =
          truthy(process.env.AESIR_LAUNCHER) &&
          !truthy(process.env.AESIR_NO_STDIN_EXIT) &&
          !truthy(process.env.AESIR_HEADLESS)
        const lifecycleWait = watchStdin
          ? Effect.raceFirst(bound.shutdown, waitForStdinClose())
          : bound.shutdown
        return yield* lifecycleWait.pipe(
          Effect.tap(() =>
            // Effect 4.1 has no timeoutTo: timeoutOrElse with a void fallback.
            Effect.promise(async () => {
              try {
                await fetch(new URL("/aesir/shutdown", url), {
                  method: "POST",
                  headers: { authorization: `Bearer ${launch.password}` },
                })
              } catch {
                /* server already ending via another path; idempotent best-effort */
              }
            }).pipe(
              Effect.timeoutOrElse({ duration: "4 seconds", orElse: () => Effect.void }),
              // Swallow every failure: shutdown routing is best-effort and
              // must never make the handler fail (keeps the declared
              // Effect<void, ...> channel intact).
              Effect.catchCause(() => Effect.void),
            ),
          ),
        )
      }),
    )
  }),
)

function truthy(value?: string) {
  return value === "1" || value?.toLowerCase() === "true"
}

function waitForStdinClose() {
  return Effect.callback<void>((resume) => {
    const close = () => resume(Effect.void)
    process.stdin.once("end", close)
    process.stdin.once("close", close)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) close()
    return Effect.sync(() => {
      process.stdin.off("end", close)
      process.stdin.off("close", close)
      process.stdin.pause()
    })
  })
}
