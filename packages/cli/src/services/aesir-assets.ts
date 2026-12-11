/**
 * Resolution for `opencode aesir` (see `commands/handlers/aesir.ts`): the
 * launcher token/password, the Aesir data dir, and the Aesir UI directory.
 *
 * Contract with `aesir-launcher/src/server.rs`: the launcher passes the
 * per-run token as both `AESIR_LAUNCHER_TOKEN` and `OPENCODE_PASSWORD` and
 * parses the `AESIR_READY http://127.0.0.1:<port>` stdout line. Everything
 * here is pure and injectable (env/exe/module dirs) so tests never touch
 * the real home directory or the running executable.
 */

import { resolveAesirDataDir } from "@opencode/server/aesir/config"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"

export interface AesirLaunchInput {
  readonly hostname?: string
  readonly port?: number
  readonly open?: boolean
  readonly uiDir?: string
}

export interface AesirLaunchOptions {
  readonly hostname: string
  /** Explicit bind port; `0` asks the OS for an ephemeral free port. */
  readonly port: number
  readonly open: boolean
  /** Resolved UI directory, when one was found. `undefined` disables the SPA. */
  readonly uiDir?: string
  /** Resolved from `AESIR_DATA_DIR` (see `@opencode/server/aesir/config`). */
  readonly dataDir: string
  /** Launcher token when the launcher supplied one; also used as the server password. */
  readonly token?: string
  /**
   * Server password. In launcher mode it equals the token and is never
   * printed. In standalone mode (`opencode aesir --open`) a per-run token is
   * minted and revealed ONLY through the one-time bootstrap URL below —
   * the static router immediately exchanges it for an HttpOnly cookie.
   */
  readonly password: string
  /** True when no launcher/env credential was supplied (standalone dev flow). */
  readonly standalone: boolean
}

export interface AesirResolveContext {
  readonly env?: NodeJS.ProcessEnv
  readonly execPath?: string
  readonly moduleDir?: string
  readonly cwd?: string
}

function nonEmpty(value: string | undefined) {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function hasIndex(dir: string) {
  return existsSync(path.join(dir, "index.html"))
}

/**
 * UI directory, in order:
 *
 * 1. `--ui-dir` flag, then `AESIR_UI_DIR` (only when it actually holds an
 *    `index.html`; an explicit-but-invalid value resolves to `undefined`
 *    and the caller warns on stderr instead of silently serving nothing).
 * 2. Bundled next to the executable: `<exe dir>/aesir-ui`, then
 *    `<exe dir>/../aesir-ui` (the `bin/opencode` bundle layout).
 * 3. Dev repo: `packages/aesir-ui` relative to this module, then relative
 *    to the working directory (`packages/aesir-ui` or `./aesir-ui`).
 */
export function resolveAesirUiDir(flag?: string, context: AesirResolveContext = {}): string | undefined {
  const env = context.env ?? process.env
  const cwd = context.cwd ?? process.cwd()
  const explicit = nonEmpty(flag) ?? nonEmpty(env.AESIR_UI_DIR)
  if (explicit !== undefined) {
    const resolved = path.resolve(cwd, explicit)
    return hasIndex(resolved) ? resolved : undefined
  }
  const exeDir = path.dirname(context.execPath ?? process.execPath)
  const moduleDir = context.moduleDir ?? import.meta.dirname
  const candidates = [
    path.join(exeDir, "aesir-ui"),
    path.resolve(exeDir, "..", "aesir-ui"),
    path.resolve(moduleDir, "../../../aesir-ui"),
    path.join(cwd, "packages", "aesir-ui"),
    path.join(cwd, "aesir-ui"),
  ]
  return [...new Set(candidates)].find(hasIndex)
}

export function resolveAesirLaunchOptions(
  input: AesirLaunchInput,
  context: AesirResolveContext = {},
): AesirLaunchOptions {
  const env = context.env ?? process.env
  const token = nonEmpty(env.AESIR_LAUNCHER_TOKEN)
  const envPassword = nonEmpty(env.OPENCODE_PASSWORD) ?? nonEmpty(env.OPENCODE_SERVER_PASSWORD)
  // F-05: standalone mode (no launcher token, no env password) must mint a
  // per-run token AND use it as the bootstrap credential — never a secret
  // random password that nothing reveals (the old code generated one and
  // left every /aesir/* call 401ing forever). The token is exchanged for an
  // HttpOnly cookie by the first authorized navigation (see router.ts).
  const standalone = token === undefined && envPassword === undefined
  const password = token ?? envPassword ?? randomBytes(32).toString("base64url")
  return {
    hostname: nonEmpty(input.hostname) ?? "127.0.0.1",
    port: input.port ?? 0,
    open: input.open ?? false,
    uiDir: resolveAesirUiDir(input.uiDir, context),
    dataDir: resolveAesirDataDir(env),
    // Standalone: the minted password IS the launcher token, so the Hono
    // guard, the outer router, and the cookie bootstrap all agree on it.
    token: standalone ? password : token,
    password,
    standalone,
  }
}

/** The stdout ready line the launcher waits for. The only stdout output of `opencode aesir`. */
export function formatAesirReadyLine(url: string) {
  return `AESIR_READY ${url}`
}

/**
 * Standalone bootstrap URL (F-05): carries the per-run token ONCE so the
 * authorized initial navigation can mint the HttpOnly session cookie.
 * Launcher mode never uses this (the launcher navigates with headers and
 * the cookie is minted from those instead — no credential in any URL).
 */
export function aesirBootstrapUrl(url: string, token: string): string {
  const separator = url.includes("?") ? "&" : "?"
  return `${url}${separator}token=${encodeURIComponent(token)}`
}

/**
 * Local-auth cookie bootstrap for standalone mode: returns the base64
 * `opencode:<token>` credential the stock `?auth_token=` path accepts, for
 * hosts that prefer the stock spelling over `?token=`.
 */
export function aesirLocalAuthToken(token: string): string {
  return Buffer.from(`opencode:${token}`, "utf8").toString("base64")
}

export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  // `rundll32 url.dll,FileProtocolHandler` needs no shell quoting on Windows.
  if (platform === "win32") return { command: "rundll32", args: ["url.dll,FileProtocolHandler", url] }
  if (platform === "darwin") return { command: "open", args: [url] }
  return { command: "xdg-open", args: [url] }
}

/** Best-effort system-browser open for standalone `--open` runs; never throws. */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const { command, args } = browserCommand(url, platform)
    const child = spawn(command, args, { detached: true, stdio: "ignore" })
    child.on("error", () => undefined)
    child.unref()
    return true
  } catch {
    return false
  }
}

export * as AesirAssets from "./aesir-assets"
