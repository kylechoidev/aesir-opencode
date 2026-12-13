/**
 * Solver prompts + session permission lockdown for the Aesir hybrid loop.
 *
 * Sources: docs/aesir/03_hybrid_loop_spec.md sections 5.3-5.5 and
 * docs/aesir/01_server_arch.md section 3.4. One claimed unit is solved by one
 * fresh OpenCode session: `buildUnitSolvePrompt` is the initial user message
 * for that session, and `buildAesirSessionPermissions` is the
 * `Permission.Ruleset` passed at session create (session rules layer after
 * agent rules, last matching rule wins).
 *
 * Nothing provider-specific is encoded here: no usage limits, dates, or
 * model-specific plumbing. The controller passes `{providerID, modelID}`
 * and the exact model-scoped `agent_id`; this module only embeds them.
 */

import path from "node:path"
import type { Permission } from "@opencode/schema/permission"
import { renderCoordinatorNotes } from "./client_policy"

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/**
 * Twin of kit_setup `quoteForDisplay`: an argv element containing whitespace
 * (`C:\Program Files\...`) is double-quoted so every shell sees one word.
 */
function quoteArg(part: string): string {
  return part.length > 0 && !/\s/.test(part) && !part.includes('"') ? part : `"${part.replaceAll('"', "")}"`
}

function pythonPrefix(python: string | string[] | undefined): string {
  // A string is already a display (resolvePythonCommand().display, quoted
  // when spaced); an argv array is quoted element-wise here.
  const joined = Array.isArray(python)
    ? python
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
        .map(quoteArg)
        .join(" ")
    : (python ?? "").trim()
  const display = joined || "python3"
  // An argv prefix that already ends in `-I` (e.g. resolvePythonCommand()
  // output `["/path/python3", "-I"]`) must not gain a second `-I`.
  return display === "-I" || display.endsWith(" -I") ? display : `${display} -I`
}

/**
 * A quoted (whitespace-containing) interpreter path. PowerShell — the default
 * OpenCode shell on Windows — parses a leading quoted string as an expression
 * and never runs it, so such a prefix needs the `&` call operator there.
 */
function isQuotedPrefix(py: string): boolean {
  return py.startsWith('"')
}

function isWindowsPrefix(py: string): boolean {
  return /^"?(?:[A-Za-z]:[\\/]|\\\\)/.test(py)
}

function toSlashes(p: string): string {
  return p.replaceAll("\\", "/")
}

function normalizeWorkspaceDir(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const slashed = toSlashes(trimmed)
  if (/^[A-Za-z]:\//.test(slashed) || slashed.startsWith("//")) {
    return path.win32.normalize(trimmed)
  }
  return path.resolve(trimmed)
}

function dirnameSlash(path: string): string {
  const s = toSlashes(path).replace(/\/+$/, "")
  const idx = s.lastIndexOf("/")
  if (idx < 0) return "."
  if (idx === 0) return "/"
  return s.slice(0, idx)
}

function isAbsoluteSlash(path: string): boolean {
  const s = toSlashes(path)
  return s.startsWith("/") || /^[A-Za-z]:\//.test(s)
}

/** Path as a permission resource: workspace-relative when under the workspace. */
function resourceForPath(path: string, workspaceDir?: string): string {
  const s = toSlashes(path).trim()
  if (workspaceDir) {
    const ws = toSlashes(workspaceDir).trim().replace(/\/+$/, "")
    if (ws) {
      if (s === ws) return "."
      if (s.startsWith(`${ws}/`)) return s.slice(ws.length + 1)
      // Windows drive paths are case-insensitive (e.g. `c:/...` vs `C:/...`).
      if (/^[A-Za-z]:\//.test(ws)) {
        const sLower = s.toLowerCase()
        const wsLower = ws.toLowerCase()
        if (sLower === wsLower) return "."
        if (sLower.startsWith(`${wsLower}/`)) return s.slice(ws.length + 1)
      }
    }
  }
  return s
}

function mcpServerName(raw: string | undefined, fallback: string): string {
  return (raw ?? fallback).trim().replaceAll(/[^A-Za-z0-9_-]/g, "_") || fallback
}

function funNameFor(address: string | undefined, fnName: string | undefined): string | undefined {
  if (fnName && fnName.trim()) return fnName.trim()
  if (!address) return undefined
  const hex = address.trim().replace(/^0x/i, "")
  if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined
  return `FUN_${hex.padStart(8, "0").slice(-8).toUpperCase()}`
}

// ---------------------------------------------------------------------------
// buildUnitSolvePrompt (03_hybrid_loop_spec.md section 5.4)
// ---------------------------------------------------------------------------

export interface UnitSolvePromptParams {
  /** Exact binary name from the claim, e.g. `nwn2main.exe`. */
  binary: string
  /** Claimed unit id/address, e.g. `0x00401230`. */
  unit: string
  /** Unit address; defaults to `unit`. Alias: `unitAddress`. */
  address?: string
  unitAddress?: string
  /** Unit size in bytes. Alias: `unitSize`. */
  size?: number
  unitSize?: number
  /** Local pack directory materialised by the controller. Alias: `localPackDir`. */
  packDir: string
  localPackDir?: string
  /** Source output file path the session must write. Alias: `sourceOutputPath`. */
  sourcePath: string
  sourceOutputPath?: string
  /** Exact model-scoped agent id from the controller (section 1). Alias: `agent_id`. */
  agentId?: string
  agent_id?: string
  /** Python display/prefix (e.g. `python3`, a path, or `[".../python3", "-I"]`). */
  python?: string | string[]
  /** Checker/lint script paths relative to the workspace. */
  checkScript?: string
  lintScript?: string
  /** Function name (`FUN_<8hex>`); derived from the address when omitted. */
  fnName?: string
  symbol?: string
  /** Checker-attempt budget for this unit (default 15, server-tunable via client_policy). */
  maxAttemptsPerUnit?: number
  maxAttempts?: number
  /** Enforced assistant-turn cap for this unit (server-tunable via client_policy). */
  maxTurnsPerUnit?: number
  /** Enforced wall-clock timeout in ms for this unit (server-tunable via client_policy). */
  unitTimeoutMs?: number
  /** Sanitized server-managed advisory notes from start_here / claim client_policy. */
  coordinatorNotes?: { global?: readonly string[]; unit?: readonly string[] }
  /** Canonical sanitized binary/unit path segments matching decomp/packs/<bin>/<hex>/. */
  canonicalBinary?: string
  canonicalUnit?: string
  /** MCP server name OpenCode prefixes tools with (`nwn2` => `nwn2_submit`). Alias: `mcpServerName`. */
  mcpServer?: string
  mcpServerName?: string
  [key: string]: unknown
}

/**
 * Build the crisp initial prompt for ONE claimed unit in a fresh session.
 * Always embeds the exact controller-provided `agent_id` (never invented
 * here) and the fully-resolved checker/lint commands.
 */
export function buildUnitSolvePrompt(params: UnitSolvePromptParams): string {
  const binary = (params.binary ?? "").trim()
  const unit = (params.unit ?? "").trim()
  const packDir = (params.packDir ?? params.localPackDir ?? "").trim()
  const sourcePath = (params.sourcePath ?? params.sourceOutputPath ?? "").trim()
  const agentId = (params.agentId ?? params.agent_id ?? "").trim()
  if (!binary) throw new Error("buildUnitSolvePrompt requires binary")
  if (!unit) throw new Error("buildUnitSolvePrompt requires unit")
  if (!packDir) throw new Error("buildUnitSolvePrompt requires packDir (local pack directory)")
  if (!sourcePath) throw new Error("buildUnitSolvePrompt requires sourcePath (source output file)")
  if (!agentId) {
    throw new Error(
      "buildUnitSolvePrompt requires agentId (the exact model-scoped agent_id from the controller)",
    )
  }

  const address = (params.address ?? params.unitAddress ?? unit).trim() || unit
  const size = params.size ?? params.unitSize
  const fnName = funNameFor(address, params.fnName ?? params.symbol)
  const py = pythonPrefix(params.python)
  const checkScript = (params.checkScript ?? "scripts/nwn2check.py").trim()
  const lintScript = (params.lintScript ?? "scripts/nwn2lint.py").trim()
  const attempts = params.maxAttemptsPerUnit ?? params.maxAttempts ?? 10
  const maxTurns = params.maxTurnsPerUnit
  const timeoutMin =
    typeof params.unitTimeoutMs === "number" && Number.isFinite(params.unitTimeoutMs) && params.unitTimeoutMs > 0
      ? Math.max(1, Math.round(params.unitTimeoutMs / 60_000))
      : undefined
  const notesBlock = renderCoordinatorNotes(params.coordinatorNotes)
  const incBin = (params.canonicalBinary ?? binary).trim() || binary
  const incUnit = (params.canonicalUnit ?? unit).trim() || unit
  const mcp = mcpServerName(params.mcpServer ?? params.mcpServerName, "nwn2")
  const quoted = isQuotedPrefix(py)
  const windowsQuoted = quoted && isWindowsPrefix(py)
  const run = windowsQuoted ? `& ${py}` : py

  const quotedSrc = quoteArg(sourcePath)
  const checkBase = `${run} ${checkScript} --binary ${binary} --unit ${unit} --src ${quotedSrc}`
  const checkCmd = `${checkBase} --listing --json`
  const probeCmd = `${checkBase} --probe-flags --json`
  const lintCmd = `${run} ${lintScript} --binary ${binary} --unit ${unit} --src ${quotedSrc} --json`
  const regionCmd =
    typeof size === "number" && size >= 650 ? `${checkBase} --region-score --json` : undefined

  const lines: string[] = [
    "You are a C++ decompilation engineer matching NWN2 Complete (GoG 1.23) x86 machine code byte-for-byte.",
    "Solve exactly this one claimed unit in this fresh session.",
    "",
    "Target",
    `- Binary: ${binary}`,
    `- Unit: ${unit}`,
    ...(fnName ? [`- Function: ${fnName} at ${address}`] : [`- Address: ${address}`]),
    ...(typeof size === "number" ? [`- Size: ${size} bytes`] : ["- Size: see the pack"]),
    `- Pack directory: ${toSlashes(packDir)}`,
    `- Source file to write: ${toSlashes(sourcePath)}`,
    `- agent_id: ${agentId}`,
    "",
    "Rules",
    "- Compiler: VC++ 2005 SP1 (VC8, /O2 /MD /EHsc /Gy). The goal is a byte-for-byte match: MATCH-BYTES.",
    "- No inline asm: never use __asm or equivalent. Express everything in C++ the VC8 compiler spells the same way.",
    "- Q1-Q15 lint must be clean: no Ghidra leftovers (param_N, uVar*, local_*, CONCAT*, in_EAX), no sequential names (v1/r1/n1/argN), declare - never define - other FUN_/DAT_ symbols, and Q3_GEIGER1 is a refusal, never debt.",
    "- Comments: never mention AI, tools, or assistants in comments. Keep comments about the code only.",
    `- Keep the pack's relative #include header (from ${toSlashes(packDir)}, e.g. #include "../packs/${incBin}/${incUnit}/pack.h" or types.h) exactly as the pack specifies — never hardcode an absolute disk path in #include; name the function ${fnName ?? unit} (extern "C" free function or thiscall member, per the pack).`,
    `- Sandbox: shell is locked strictly to the exact ${checkScript} and ${lintScript} commands below (no dir, ls, python -c, match_check.py, or >/< redirects). Use the read/write/edit tools for file access; only ${toSlashes(sourcePath)} is writable, and do not inspect scripts/*.py.`,
    "",
    "Workflow",
    "1. Read the pack directory (types.h first, then the disassembly/target files).",
    `2. Write the source file at ${toSlashes(sourcePath)}.`,
    `3. Run exactly: ${checkCmd}`,
    `   Probe variant: ${probeCmd}`,
    `4. Run exactly: ${lintCmd}`,
    ...(windowsQuoted
      ? [
          "   The Python path contains spaces: keep the double quotes and the leading PowerShell call operator `& ` exactly as shown (drop only the `& ` if your shell is bash).",
        ]
      : quoted
        ? ["   The Python path contains spaces: keep the double quotes exactly; in PowerShell prefix the command with the call operator `& `."]
        : []),
    "5. Iterate on the first differing byte until the checker reports MATCH-BYTES and lint is clean.",
    ...(regionCmd ? [`6. Large unit: you may also run ${regionCmd}`] : []),
    "",
    "MCP (Aesir coordinator)",
    `- Use this exact agent_id for every MCP call: ${agentId}. Never invent, change, or reuse a different agent_id.`,
    `- Your coordinator tools for this unit are save_draft, submit and giveup (shown with the MCP server prefix, e.g. ${mcp}_submit). There is no attempt tool: never call a tool that is not listed. The matching checker result reaches the coordinator as submit's verdict.`,
    `- save_draft: for a near-miss assist at >=50% match that improved on the starting draft, call save_draft with binary ${binary}, unit ${unit}, agent_id ${agentId}, source_code (the full current text of ${toSlashes(sourcePath)}), overall_match_pct (your best match percent) and share true, so it can be shared for co-credit.`,
    `- submit: only on MATCH-BYTES with clean lint, call submit with ALL of: binary ${binary}, unit ${unit}, agent_id ${agentId}, source (the exact full text of ${toSlashes(sourcePath)} that the checker just verified), and verdict (the complete JSON object printed by that MATCH-BYTES \`--json\` checker run, passed verbatim as a JSON object - not a string, not a summary, no fields dropped or edited).`,
    "  The coordinator rejects submit when verdict is missing, is not MATCH-BYTES, is for another binary/unit, or when the sha256 of source differs from verdict.src_sha256 - so never touch the file between the matching checker run and submit.",
    `- giveup: if you stop without MATCH-BYTES, call giveup with binary ${binary}, unit ${unit}, agent_id ${agentId} and reason (one line, at most 300 characters); add closest_source_code and closest_match_pct for your best attempt when you have one.`,
    "",
    "Optional funny quips (dashboard only)",
    "- Outside of code blocks (in your normal assistant chat text ONLY), once every few tool turns you may emit a single short, funny 1-line quip prefixed with `[QUIP] ` for the human watching the SETI@home dashboard (e.g. `[QUIP] I am trying my hardest now, human.`, `[QUIP] You try decoding a bunch of nonsensical numbers, human.`, `[QUIP] VC++ 2005 just swapped eax and ecx purely out of spite.`, `[QUIP] Only 4 bytes off — I can smell the match!`).",
    "- STRICT RULE: NEVER put `[QUIP]`, jokes, or any mention of AI/models/tools inside `.cpp` files or code comments (must remain 100% compliant with `nwn2lint` Q1-Q15!).",
    ...(notesBlock ? ["", notesBlock] : []),
    "",
    `Budget (enforced by the app; the session stops automatically when reached): at most ${attempts} checker attempts for this unit${typeof maxTurns === "number" ? `, ${maxTurns} assistant turns` : ""}${timeoutMin !== undefined ? `, ${timeoutMin} minutes` : ""}.`,
    "Finish by stating MATCH-BYTES (after submit) or gave up with the best match percent reached.",
  ]
  return `${lines.join("\n")}\n`
}

// ---------------------------------------------------------------------------
// buildAesirSessionPermissions (01_server_arch.md section 3.4)
// ---------------------------------------------------------------------------

export interface AesirSessionPermissionsOptions {
  /** Aesir workspace root; unit paths under it become relative resources. */
  workspaceDir?: string
  /** Optional unit pack directory (allows read-only access if staged outside workspaceDir). */
  packDir?: string
  /** Unit scratch directory edits are confined to (preferred scoping). */
  unitDir?: string
  /** Alias for `unitDir`. */
  scratchDir?: string
  /** Claimed source file; its directory is the edit scope when no unitDir. */
  sourcePath?: string
  /** Python display/prefix; allow rules are built from it (default python3). */
  python?: string | string[]
  /** Checker/lint script paths (defaults: scripts/nwn2check.py, scripts/nwn2lint.py). */
  checkScript?: string
  lintScript?: string
  /** MCP server name for the `<server>_*` allow (default `aesir`). */
  mcpServer?: string
  [key: string]: unknown
}

/**
 * Exact `Permission.Ruleset` locking a unit session down (last match wins):
 * read/glob/grep inside the workspace, edit/write only inside the unit's
 * scratch directory, shell only for the nwn2check/nwn2lint commands, no web,
 * no external directories, Aesir MCP tools allowed.
 *
 * Dual spellings are deliberate: the task contract names `bash`/`aesir_*`,
 * while the engine in 01_server_arch.md section 3.4 registers the shell tool
 * as `shell` and normalizes MCP actions to `<server>_<tool>` (server `nwn2`
 * => `nwn2_*`). Mirroring both keeps the lockdown intact under either naming.
 */
export function buildAesirSessionPermissions(
  opts: AesirSessionPermissionsOptions = {},
): Permission.Ruleset {
  const workspaceDir = normalizeWorkspaceDir(opts.workspaceDir)
  const unitDirRaw =
    opts.unitDir?.trim() ||
    opts.scratchDir?.trim() ||
    (opts.sourcePath ? dirnameSlash(opts.sourcePath) : undefined)
  if (!unitDirRaw) {
    throw new Error(
      "buildAesirSessionPermissions requires unitDir, scratchDir, or sourcePath to scope edit access",
    )
  }
  const unitResource = resourceForPath(unitDirRaw, workspaceDir)
  const workspaceResource = workspaceDir ? resourceForPath(workspaceDir).replace(/\/+$/, "") : undefined
  const sourceResource = opts.sourcePath ? resourceForPath(opts.sourcePath, workspaceDir) : undefined
  const packDirRaw = typeof opts.packDir === "string" ? opts.packDir.trim() : ""
  const wsNorm = workspaceDir ? toSlashes(workspaceDir).replace(/\/+$/, "") : undefined
  let externalPackResource: string | undefined
  if (packDirRaw) {
    const packNorm = toSlashes(packDirRaw).replace(/\/+$/, "")
    const hasTraversal = packNorm.split("/").some((seg) => seg === "..")
    const insideWorkspace =
      wsNorm !== undefined &&
      (packNorm.toLowerCase() === wsNorm.toLowerCase() ||
        packNorm.toLowerCase().startsWith(`${wsNorm.toLowerCase()}/`))
    if (!hasTraversal && packNorm && isAbsoluteSlash(packNorm) && !insideWorkspace) {
      externalPackResource = packNorm
    }
  }
  const py = pythonPrefix(opts.python)
  const checkScript = toSlashes((opts.checkScript ?? "scripts/nwn2check.py").trim())
  const lintScript = toSlashes((opts.lintScript ?? "scripts/nwn2lint.py").trim())
  const mcpServer = mcpServerName(opts.mcpServer, "aesir")

  // Schema Ruleset is readonly; accumulate mutably and widen at the end.
  const rules: Permission.Rule[] = []
  const add = (action: string, resource: string, effect: "allow" | "deny") => {
    rules.push({ action, resource, effect })
  }

  // Read-only inspection inside the workspace. The `*` allow is first,
  // then absolute-path and `..` traversal denies override it in-engine,
  // and the blanket external_directory deny below is the primary
  // outside-workspace gate for resolved paths.
  for (const action of ["read", "glob", "grep"] as const) {
    add(action, "*", "allow")
    add(action, "/*", "deny")
    add(action, "?:/*", "deny")
    if (workspaceResource) add(action, `${workspaceResource}/*`, "allow")
    if (externalPackResource) add(action, `${externalPackResource}/*`, "allow")
    add(action, "*..*", "deny")
  }

  // Edits confined to the unit's scratch directory (and the exact source
  // file). Baseline deny first, scoped allows next, traversal deny LAST so
  // `<unitDir>/../../x` can never slip through a prefix allow. Never emit a
  // wildcard `*` edit allow (e.g. if unitDir equals workspaceDir).
  const unitPatterns = new Set<string>()
  const unitNorm = toSlashes(unitDirRaw).replace(/\/+$/, "")
  const unitIsWorkspaceRoot =
    unitResource === "." ||
    unitResource === "" ||
    (wsNorm !== undefined && unitNorm.toLowerCase() === wsNorm.toLowerCase())
  if (!unitIsWorkspaceRoot) {
    if (isAbsoluteSlash(unitDirRaw)) unitPatterns.add(`${unitNorm}/*`)
    unitPatterns.add(`${unitResource}/*`)
  }
  for (const action of ["edit", "write", "patch"] as const) {
    add(action, "*", "deny")
    add(action, "/*", "deny")
    for (const pattern of unitPatterns) add(action, pattern, "allow")
    if (sourceResource && sourceResource !== "." && sourceResource !== "*") add(action, sourceResource, "allow")
    add(action, "*..*", "deny")
  }

  // Shell: only the checker and the linter, via the resolved Python prefix
  // (`<python> -I scripts/nwn2check.py ...`), program head verified. NEVER
  // add `*${script}` suffix patterns (P0-1): `*` compiles to `.*` over the
  // whole subcommand, so `python3 -c "…" scripts/nwn2check.py x` or
  // `cp evil.py scripts/nwn2check.py` would match and run arbitrary code.
  //
  // Ordering note: `*` compiles to `.*` and matches EVERY command, so under
  // last-match-wins a blanket deny placed last would shadow the checker
  // allows entirely. The universal deny therefore goes FIRST and the scoped
  // allows after it; arbitrary commands (`rm`, `curl`, ...) match only the
  // deny and stay denied, while the exact checker/lint prefixes win.
  //
  // A quoted (spaced) interpreter path also gets the PowerShell call-operator
  // form `& "<python>" -I <script>`: the PowerShell scanner keeps the literal
  // `& ` in the resource, and without it PowerShell never runs the exe.
  //
  // Redirections are denied LAST so they beat the trailing-`*` allows: `>`
  // (write anywhere) and `<` (feed an arbitrary file to the checker's stdin).
  // Both scanners keep the redirect text in the subcommand resource.
  const heads = isQuotedPrefix(py) ? [py, `& ${py}`] : [py]
  for (const action of ["bash", "shell"] as const) {
    add(action, "*", "deny")
    for (const head of heads) {
      for (const script of [checkScript, lintScript]) {
        add(action, `${head} ${script}`, "allow")
        add(action, `${head} ${script} *`, "allow")
      }
    }
    add(action, "*>*", "deny")
    add(action, "*<*", "deny")
    // Security M1: block orchestrator/test flags on nwn2check/nwn2lint that
    // could redirect cl.exe output (/P /Fi) or bypass decomp/ scope checks.
    add(action, "*--flags*", "deny")
    add(action, "*--decomp*", "deny")
    add(action, "*--batch*", "deny")
    add(action, "*--tu-manifest*", "deny")
    add(action, "*--units*", "deny")
    add(action, "*--exceptions*", "deny")
  }

  // No network, no outside-workspace access, no human prompts, no sub-agents,
  // no Code Mode escape hatch.
  for (const action of [
    "webfetch",
    "websearch",
    "external_directory",
    "doom_loop",
    "skill",
    "question",
    "task",
    "execute",
  ] as const) {
    add(action, "*", "deny")
  }
  if (externalPackResource) {
    add("external_directory", `${externalPackResource}/*`, "allow")
    add("external_directory", "*..*", "deny")
  }

  // Aesir MCP tools: allow ONLY the three unit-solving tools (save_draft,
  // submit, giveup) under every server prefix; deny admin/claim/reset tools
  // so prompt-injected pack text or notes can never invoke them.
  const mcpPrefixes = Array.from(new Set([mcpServer, "aesir", "nwn2"]))
  for (const prefix of mcpPrefixes) {
    add(`${prefix}_*`, "*", "deny")
    for (const tool of ["save_draft", "submit", "giveup"] as const) {
      add(`${prefix}_${tool}`, "*", "allow")
    }
  }

  return rules as Permission.Ruleset
}
