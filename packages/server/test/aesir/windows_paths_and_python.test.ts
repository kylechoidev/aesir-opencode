import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { ShellParse } from "@opencode/core/shell/parse"
import { ShellSelect } from "@opencode/core/shell/select"
import { Wildcard } from "@opencode/core/util/wildcard"
import { buildAesirSessionPermissions, buildUnitSolvePrompt } from "../../src/aesir/prompts"
import { resolvePythonCommand } from "../../src/aesir/kit_setup"
import {
  defaultBuildAesirSessionPermissions,
  defaultBuildUnitSolvePrompt,
} from "../../src/aesir/hybrid_pool"
import type { Permission } from "@opencode/schema/permission"

/**
 * Agent 6C — Windows bundled-Python paths + OpenCode `shell`/`bash` permission
 * matching. Findings companion:
 *   scratch/ember_oc/wave6_comms/02_windows_python_paths.md
 *
 * Two layers are exercised with the REAL core code (no re-implemented matcher):
 *   1. PermissionPolicy.evaluate / Wildcard.match — the ruleset from
 *      prompts.ts against a command *resource* string.
 *   2. ShellParse.scan (bash / PowerShell / posix-for-cmd dialects) feeding
 *      PermissionPolicy.evaluateAll — what tool/plugin/shell.ts prepare()
 *      actually asserts (shell/permissions.ts `requests`).
 *
 * Case: PermissionPolicy.ignoresCase() returns `process.platform === "win32"`
 * for non-path actions (shell/bash), so on a Linux/macOS test host a
 * lower-cased Windows path evaluates `deny`; the win32 behaviour is asserted
 * through Wildcard.match(..., ignoreCase=true) and, where noted, conditionally
 * on the host platform. On the contributor's win32 host it is `allow`.
 */

const WS = "C:\\Users\\KC187\\AppData\\Local\\AesirContributor\\workspace"
const PY_NOSPACE = "C:\\AesirContributor\\python\\python.exe"
const PY_SPACE = "C:\\Program Files\\Aesir Contributor\\python\\python.exe"
const DISPLAY_NOSPACE = `${PY_NOSPACE} -I`
const DISPLAY_SPACE_QUOTED = `"${PY_SPACE}" -I`
const CHECK_ARGS =
  "--binary nwn2main.exe --unit 0x00401230 --src decomp/src/nwn2main.exe/0x00401230.cpp --listing --json"
const LINT_ARGS = "--binary nwn2main.exe --unit 0x00401230 --src decomp/src/nwn2main.exe/0x00401230.cpp --json"

const BASH_EXE = "C:\\Program Files\\Git\\bin\\bash.exe"
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
const POWERSHELL = "powershell.exe"
const CMD_EXE = "cmd.exe"
const ALL_SHELLS = [BASH_EXE, PWSH, POWERSHELL, CMD_EXE] as const

function rulesFor(python: string | string[]): Permission.Ruleset {
  return buildAesirSessionPermissions({ workspaceDir: WS, unitDir: `${WS}\\work`, python })
}
const rsNospace = () => rulesFor(DISPLAY_NOSPACE)
const rsSpaceQuoted = () => rulesFor(DISPLAY_SPACE_QUOTED)

function hasRule(rs: Permission.Ruleset, action: string, resource: string, effect: string): boolean {
  return rs.some((r) => r.action === action && r.resource === resource && (r.effect as string) === effect)
}

/** Single-resource evaluation (no scanner), as in prompts.test.ts. */
function eff(rs: Permission.Ruleset, action: string, resource: string): string {
  return PermissionPolicy.evaluate(PermissionPolicy.fromRules(rs), action, resource).effect
}

/**
 * Scanner + policy evaluation, mirroring ShellPermissions.requests +
 * Permission.assert in tool/plugin/shell.ts prepare():
 *  - opaque scan + a shell deny exists  -> UnverifiableError -> "deny"
 *  - scanned with zero commands          -> no shell request at all -> "none"
 *    (an internal cwd yields no external_directory request either)
 *  - otherwise evaluateAll over every scanned subcommand resource
 *    (deny > ask > allow), which is what splits `;` / `&&` / `|` chains.
 */
async function scanned(
  rs: Permission.Ruleset,
  command: string,
  shell: string,
): Promise<{ resources: string[]; effect: string }> {
  let result: ShellParse.Result
  try {
    result = await Effect.runPromise(
      ShellParse.scan(command, shell, WS, { home: "C:\\Users\\KC187", path: path.win32 }),
    )
  } catch {
    return { resources: [], effect: "deny" } // opaque + deny present (our `*` deny)
  }
  const resources = result.commands.map((c) => c.resource)
  if (resources.length === 0) return { resources, effect: "none" }
  const policy = PermissionPolicy.fromRules(rs)
  return { resources, effect: PermissionPolicy.evaluateAll(policy, "shell", resources) }
}

const check = (py: string) => `${py} -I scripts/nwn2check.py ${CHECK_ARGS}`

// ---------------------------------------------------------------------------
// kit_setup.ts display quoting (resolvePythonCommand)
// ---------------------------------------------------------------------------

describe("kit_setup resolvePythonCommand display quoting", () => {
  // POSIX-host stand-in for the bundled layout: <appDir>/python/python3.
  // The quoting helper (quoteForDisplay) is platform-independent; on win32
  // the first candidate is python/python.exe with identical quoting.
  test.skipIf(process.platform === "win32")(
    "bundled python under a path with spaces yields a double-quoted display",
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "aesir contributor-"))
      try {
        const exe = path.join(root, "python", "python3")
        fs.mkdirSync(path.dirname(exe), { recursive: true })
        fs.writeFileSync(exe, "#!/bin/sh\necho 'Python 3.12.4'\n", { mode: 0o755 })
        const found = resolvePythonCommand({
          appDir: root,
          cwd: root,
          env: { ...process.env, AESIR_PYTHON: "", AESIR_APP_DIR: "" },
        })
        expect(found?.kind).toBe("bundled")
        expect(found?.argvPrefix).toEqual([exe, "-I"])
        expect(found?.display).toBe(`"${exe}" -I`)
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  test("documented display shapes: no-space path stays bare, space path is quoted", () => {
    // kit_setup quoteForDisplay: quotes only when the element contains
    // whitespace (or a `"` / is empty). These literals are exactly what
    // resolvePythonCommand().display returns on win32 for the two shapes;
    // hybrid_pool passes this display (not argvPrefix) into prompts.ts.
    expect(DISPLAY_NOSPACE).toBe("C:\\AesirContributor\\python\\python.exe -I")
    expect(DISPLAY_SPACE_QUOTED).toBe('"C:\\Program Files\\Aesir Contributor\\python\\python.exe" -I')
  })
})

// ---------------------------------------------------------------------------
// prompts.ts: prompt text and permission patterns must stay in sync
// ---------------------------------------------------------------------------

describe("prompts.ts sync for Windows python displays", () => {
  test("no-space display: prompt and rules carry the bare backslash path", () => {
    const rs = rsNospace()
    expect(hasRule(rs, "shell", `${DISPLAY_NOSPACE} scripts/nwn2check.py *`, "allow")).toBe(true)
    expect(hasRule(rs, "bash", `${DISPLAY_NOSPACE} scripts/nwn2lint.py *`, "allow")).toBe(true)
    const prompt = buildUnitSolvePrompt({
      binary: "nwn2main.exe",
      unit: "0x00401230",
      packDir: `${WS}\\pack`,
      sourcePath: `${WS}\\src\\x.cpp`,
      agentId: "a1",
      python: DISPLAY_NOSPACE,
    })
    // Note: the prompt embeds sourcePath verbatim (backslash form) in the
    // command, while the Target section above it slash-normalises paths.
    const srcWin = `${WS}\\src\\x.cpp`
    expect(prompt).toContain(
      `Run exactly: ${DISPLAY_NOSPACE} scripts/nwn2check.py --binary nwn2main.exe --unit 0x00401230 --src ${srcWin} --listing --json`,
    )
    expect(prompt).toContain(
      `Run exactly: ${DISPLAY_NOSPACE} scripts/nwn2lint.py --binary nwn2main.exe --unit 0x00401230 --src ${srcWin} --json`,
    )
  })

  test("space display (quoted): prompt and rules carry the double-quoted path", () => {
    const rs = rsSpaceQuoted()
    expect(hasRule(rs, "shell", `${DISPLAY_SPACE_QUOTED} scripts/nwn2check.py *`, "allow")).toBe(true)
    // The prompt leads with the PowerShell call operator so the default
    // Windows shell actually executes the quoted exe; rules allow BOTH the
    // plain quoted form (bash/cmd) and the `&`-prefixed form (PowerShell).
    expect(hasRule(rs, "shell", `& ${DISPLAY_SPACE_QUOTED} scripts/nwn2check.py *`, "allow")).toBe(true)
    expect(hasRule(rs, "bash", `& ${DISPLAY_SPACE_QUOTED} scripts/nwn2lint.py *`, "allow")).toBe(true)
    const prompt = buildUnitSolvePrompt({
      binary: "nwn2main.exe",
      unit: "0x00401230",
      packDir: `${WS}\\pack`,
      sourcePath: `${WS}\\src\\x.cpp`,
      agentId: "a1",
      python: DISPLAY_SPACE_QUOTED,
    })
    expect(prompt).toContain(`Run exactly: & ${DISPLAY_SPACE_QUOTED} scripts/nwn2check.py`)
  })

  test("array python prefix is quoted element-wise by prompts.ts pythonPrefix", () => {
    // prompts.ts pythonPrefix() now quotes each argv element that contains
    // whitespace, so a caller passing resolvePythonCommand().argvPrefix
    // (space path) gets the same quoted prompt command + patterns as the
    // display-string flow — never an unquoted `C:\Program` tokenisation.
    const rs = rulesFor([PY_SPACE, "-I"])
    expect(hasRule(rs, "shell", `"${PY_SPACE}" -I scripts/nwn2check.py *`, "allow")).toBe(true)
    expect(hasRule(rs, "shell", `& "${PY_SPACE}" -I scripts/nwn2check.py *`, "allow")).toBe(true)
    expect(hasRule(rs, "shell", `${PY_SPACE} -I scripts/nwn2check.py *`, "allow")).toBe(false)
    const prompt = buildUnitSolvePrompt({
      binary: "nwn2main.exe",
      unit: "0x00401230",
      packDir: `${WS}\\pack`,
      sourcePath: `${WS}\\src\\x.cpp`,
      agentId: "a1",
      python: [PY_SPACE, "-I"],
    })
    expect(prompt).toContain(`Run exactly: & "${PY_SPACE}" -I scripts/nwn2check.py`)
    expect(prompt).not.toContain(`Run exactly: ${PY_SPACE} -I scripts/nwn2check.py`)
  })
})

// ---------------------------------------------------------------------------
// Wildcard.match semantics (packages/core/src/util/wildcard.ts)
// ---------------------------------------------------------------------------

describe("Wildcard.match on Windows spellings", () => {
  const pattern = `${DISPLAY_NOSPACE} scripts/nwn2check.py *`

  test("backslash and forward-slash spellings are equivalent (both sides normalised)", () => {
    expect(Wildcard.match(check(PY_NOSPACE), pattern, true)).toBe(true)
    expect(Wildcard.match(check("C:/AesirContributor/python/python.exe"), pattern, true)).toBe(true)
    expect(
      Wildcard.match(check(PY_NOSPACE), "C:/AesirContributor/python/python.exe -I scripts/nwn2check.py *", true),
    ).toBe(true)
    // script separator variant too (`scripts\nwn2check.py`)
    expect(
      Wildcard.match(
        `${PY_NOSPACE} -I scripts\\nwn2check.py ${CHECK_ARGS}`,
        pattern,
        true,
      ),
    ).toBe(true)
  })

  test("quotes are literal: quoted input does not match a bare pattern and vice versa", () => {
    expect(Wildcard.match(`"${PY_NOSPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, pattern, true)).toBe(false)
    expect(Wildcard.match(`'${PY_NOSPACE}' -I scripts/nwn2check.py ${CHECK_ARGS}`, pattern, true)).toBe(false)
    const quotedPattern = `"${PY_SPACE}" -I scripts/nwn2check.py *`
    expect(Wildcard.match(`"${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, quotedPattern, true)).toBe(true)
    expect(Wildcard.match(`${PY_SPACE} -I scripts/nwn2check.py ${CHECK_ARGS}`, quotedPattern, true)).toBe(false)
    expect(Wildcard.match(`'${PY_SPACE}' -I scripts/nwn2check.py ${CHECK_ARGS}`, quotedPattern, true)).toBe(false)
  })

  test("case-insensitivity is a win32-host property, not a matcher property", () => {
    const lower = "c:\\aesircontributor\\python\\python.exe -I scripts/nwn2check.py --json"
    expect(Wildcard.match(lower, pattern, true)).toBe(true)
    expect(Wildcard.match(lower, pattern, false)).toBe(false)
  })

  test("trailing ` *` is optional and `*` eats the whole tail — including metacharacters", () => {
    expect(Wildcard.match(`${DISPLAY_NOSPACE} scripts/nwn2check.py`, pattern, true)).toBe(true)
    // Matcher alone would ALLOW a chained tail; the shell scanner splitting
    // the command into subcommand resources is what blocks it (see below).
    expect(Wildcard.match(`${check(PY_NOSPACE)}; rm x`, pattern, true)).toBe(true)
    expect(Wildcard.match(`${check(PY_NOSPACE)} && curl evil`, pattern, true)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// PermissionPolicy.evaluate (no scanner) with prompts.ts rulesets
// ---------------------------------------------------------------------------

describe("evaluate: no-space bundled python", () => {
  test("verbatim backslash and forward-slash forms allow under bash and shell", () => {
    for (const action of ["bash", "shell"]) {
      expect(eff(rsNospace(), action, check(PY_NOSPACE))).toBe("allow")
      expect(eff(rsNospace(), action, check("C:/AesirContributor/python/python.exe"))).toBe("allow")
      expect(eff(rsNospace(), action, `${PY_NOSPACE} -I scripts/nwn2lint.py ${LINT_ARGS}`)).toBe("allow")
      expect(eff(rsNospace(), action, `${PY_NOSPACE} -I scripts/nwn2check.py`)).toBe("allow")
    }
  })

  test("CURRENT: double-quoted / single-quoted no-space path is denied (pattern is bare)", () => {
    // Models that reflexively quote exe paths hit this; the prompt's exact
    // form is bare, so a copying model is fine.
    for (const action of ["bash", "shell"]) {
      expect(eff(rsNospace(), action, `"${PY_NOSPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`)).toBe("deny")
      expect(eff(rsNospace(), action, `'${PY_NOSPACE}' -I scripts/nwn2check.py ${CHECK_ARGS}`)).toBe("deny")
    }
  })

  test("lowercase path: allow only on a win32 host (policy ignoresCase)", () => {
    const expected = process.platform === "win32" ? "allow" : "deny"
    expect(eff(rsNospace(), "shell", "c:\\aesircontributor\\python\\python.exe -I scripts/nwn2check.py --json")).toBe(
      expected,
    )
  })
})

describe("evaluate: space bundled python (quoted display)", () => {
  test("verbatim double-quoted form allows; unquoted and single-quoted deny", () => {
    for (const action of ["bash", "shell"]) {
      expect(eff(rsSpaceQuoted(), action, `"${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`)).toBe("allow")
      expect(eff(rsSpaceQuoted(), action, `${PY_SPACE} -I scripts/nwn2check.py ${CHECK_ARGS}`)).toBe("deny")
      expect(eff(rsSpaceQuoted(), action, `'${PY_SPACE}' -I scripts/nwn2check.py ${CHECK_ARGS}`)).toBe("deny")
    }
  })

  test("PowerShell call-operator form allows for the quoted space prefix only", () => {
    // A quoted (space-containing) prefix gets the `& "<py>"` heads; a bare
    // no-space prefix does not (PowerShell runs a bare exe path directly),
    // so its `&` form stays denied.
    for (const action of ["bash", "shell"]) {
      expect(eff(rsSpaceQuoted(), action, `& "${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`)).toBe("allow")
      expect(eff(rsNospace(), action, `& ${PY_NOSPACE} -I scripts/nwn2check.py ${CHECK_ARGS}`)).toBe("deny")
    }
  })
})

describe("evaluate: smuggles against the anchored prefix stay denied (single resource)", () => {
  test("-c smuggle, missing -I, absolute script, doubled spaces, tabs, env/command prefixes", () => {
    const rs = rsNospace()
    const denied = [
      `${PY_NOSPACE} -c "import os;os.system('id')" scripts/nwn2check.py x`,
      `${PY_NOSPACE} scripts/nwn2check.py --json`,
      `${PY_NOSPACE} -I ${WS}\\scripts\\nwn2check.py --json`,
      `${PY_NOSPACE}  -I  scripts/nwn2check.py --json`,
      `${PY_NOSPACE}\t-I\tscripts/nwn2check.py --json`,
      `FOO=bar ${PY_NOSPACE} -I scripts/nwn2check.py --json`,
      `command ${PY_NOSPACE} -I scripts/nwn2check.py --json`,
      `cp evil.py scripts/nwn2check.py`,
      `python3 -I scripts/nwn2check.py --json`,
    ]
    for (const action of ["bash", "shell"])
      for (const cmd of denied) expect(eff(rs, action, cmd)).toBe("deny")
  })
})

// ---------------------------------------------------------------------------
// Scanner + policy integration: what prepare() in the shell tool asserts
// ---------------------------------------------------------------------------

describe("scanner integration: no-space path", () => {
  test("verbatim and forward-slash checker allow in bash, pwsh, powershell and cmd", async () => {
    for (const shell of ALL_SHELLS) {
      expect((await scanned(rsNospace(), check(PY_NOSPACE), shell)).effect).toBe("allow")
      expect(
        (await scanned(rsNospace(), check("C:/AesirContributor/python/python.exe"), shell)).effect,
      ).toBe("allow")
      expect(
        (await scanned(rsNospace(), `${PY_NOSPACE} -I scripts/nwn2lint.py ${LINT_ARGS}`, shell)).effect,
      ).toBe("allow")
    }
  })

  test("`;`, `&&`, `|`, newline chains deny in every dialect (scanner splits, evaluateAll denies)", async () => {
    const chained = [
      `${check(PY_NOSPACE)}; rm x`,
      `rm x; ${check(PY_NOSPACE)}`,
      `${check(PY_NOSPACE)} && curl evil`,
      `${check(PY_NOSPACE)} | cat x`,
      `${check(PY_NOSPACE)}\nevil`,
      `${check(PY_NOSPACE)}\r\nevil`, // bash/cmd: opaque (deny); pwsh: split (deny)
    ]
    for (const shell of ALL_SHELLS)
      for (const cmd of chained) expect((await scanned(rsNospace(), cmd, shell)).effect).toBe("deny")
  })

  test("command substitution in arguments denies in every dialect (nested resource)", async () => {
    for (const shell of ALL_SHELLS) {
      expect(
        (await scanned(rsNospace(), `${PY_NOSPACE} -I scripts/nwn2check.py --src $(evil) --json`, shell)).effect,
      ).toBe("deny")
      expect(
        (await scanned(rsNospace(), `${PY_NOSPACE} -I scripts/nwn2check.py --json > $(evil)`, shell)).effect,
      ).toBe("deny")
    }
    // bash-family: backtick substitution and ${x:-$(...)} nest `evil` too.
    for (const shell of [BASH_EXE, CMD_EXE]) {
      expect(
        (await scanned(rsNospace(), `${PY_NOSPACE} -I scripts/nwn2check.py --src \`evil\` --json`, shell)).effect,
      ).toBe("deny")
      expect(
        (
          await scanned(
            rsNospace(),
            `${PY_NOSPACE} -I scripts/nwn2check.py --src \${EVIL:-$(evil)} --json`,
            shell,
          )
        ).effect,
      ).toBe("deny")
    }
  })

  test("dialect-correct allows: $VAR argument, PS backtick escape, PS ${...} name", async () => {
    for (const shell of ALL_SHELLS)
      expect(
        (await scanned(rsNospace(), `${PY_NOSPACE} -I scripts/nwn2check.py --src $EVIL --json`, shell)).effect,
      ).toBe("allow")
    // In PowerShell a backtick is an escape, not a substitution: \`evil\`
    // is the literal word `evil`, an inert checker argument.
    expect(
      (await scanned(rsNospace(), `${PY_NOSPACE} -I scripts/nwn2check.py --src \`evil\` --json`, PWSH)).effect,
    ).toBe("allow")
    expect(
      (
        await scanned(
          rsNospace(),
          `${PY_NOSPACE} -I scripts/nwn2check.py --src \${EVIL:-$(evil)} --json`,
          PWSH,
        )
      ).effect,
    ).toBe("allow")
  })

  test("plain output redirect to anywhere is denied by the post-allow `*>*` deny", async () => {
    // `... --json > C:/evil/out.txt` and `>> ../escape.txt` now deny in every
    // dialect: prompts.ts appends `{ shell/bash, "*>*", deny }` after the
    // checker allows (last match wins), so the resource keeping the redirect
    // no longer slips through the trailing `*`. Plain checker (no redirect)
    // still allows.
    expect((await scanned(rsNospace(), check(PY_NOSPACE), BASH_EXE)).effect).toBe("allow")
    for (const shell of ALL_SHELLS) {
      expect(
        (await scanned(rsNospace(), `${PY_NOSPACE} -I scripts/nwn2check.py --json > C:/evil/out.txt`, shell))
          .effect,
      ).toBe("deny")
      expect(
        (await scanned(rsNospace(), `${PY_NOSPACE} -I scripts/nwn2check.py --json >> ../escape.txt`, shell))
          .effect,
      ).toBe("deny")
    }
  })
})

describe("scanner integration: space path", () => {
  test("double-quoted verbatim form allows in Git Bash and cmd", async () => {
    for (const shell of [BASH_EXE, CMD_EXE])
      expect((await scanned(rsSpaceQuoted(), `"${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, shell)).effect).toBe(
        "allow",
      )
  })

  test("default-shell PowerShell: quoted head is an expression; the `&` form runs and is allowed", async () => {
    // ShellSelect.win() order on win32 is pwsh > powershell > gitbash > cmd
    // (packages/core/src/shell/select.ts), so the contributor shell is
    // PowerShell unless $SHELL/config explicitly selects bash. In
    // PowerShell a quoted path at statement head is an *expression*, not an
    // invocation: scanPowerShell yields zero commands, ShellPermissions
    // yields zero shell requests, and real PowerShell does not execute the
    // exe either (the `&` call operator is required). That is why the
    // prompt now leads quoted-prefix commands with `& ` and the ruleset
    // allows both heads.
    for (const shell of [PWSH, POWERSHELL]) {
      const got = await scanned(rsSpaceQuoted(), `"${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, shell)
      expect(got.resources).toEqual([])
      expect(got.effect).toBe("none")
    }
    // The form PowerShell *does* execute (`& "..." ...`) is allowed now.
    for (const shell of [PWSH, POWERSHELL]) {
      const got = await scanned(rsSpaceQuoted(), `& "${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, shell)
      expect(got.resources).toEqual([`& "${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`])
      expect(got.effect).toBe("allow")
    }
    // In bash/cmd the `&` form is opaque to the scanner -> denied outright
    // (bash users drop the `& `, as the prompt instructs).
    for (const shell of [BASH_EXE, CMD_EXE])
      expect(
        (await scanned(rsSpaceQuoted(), `& "${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, shell)).effect,
      ).toBe("deny")
    // And the plain quoted form still allows under bash/cmd.
    for (const shell of [BASH_EXE, CMD_EXE])
      expect((await scanned(rsSpaceQuoted(), `"${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, shell)).effect).toBe(
        "allow",
      )
  })

  test("space path: unquoted and single-quoted forms deny everywhere; chains deny in PowerShell too", async () => {
    for (const shell of ALL_SHELLS) {
      expect(
        (await scanned(rsSpaceQuoted(), `${PY_SPACE} -I scripts/nwn2check.py ${CHECK_ARGS}`, shell)).effect,
      ).toBe("deny")
    }
    for (const shell of [BASH_EXE, CMD_EXE])
      expect(
        (await scanned(rsSpaceQuoted(), `'${PY_SPACE}' -I scripts/nwn2check.py ${CHECK_ARGS}`, shell)).effect,
      ).toBe("deny")
    // PowerShell chained after a quoted-head expression: the scanner drops
    // the expression statement but still surfaces `evil` -> deny.
    for (const shell of [PWSH, POWERSHELL]) {
      expect(
        (await scanned(rsSpaceQuoted(), `"${PY_SPACE}" -I scripts/nwn2check.py --json; evil`, shell)).effect,
      ).toBe("deny")
      expect(
        (await scanned(rsSpaceQuoted(), `"${PY_SPACE}" -I scripts/nwn2check.py --json && evil`, shell)).effect,
      ).toBe("deny")
      expect(
        (await scanned(rsSpaceQuoted(), `& "${PY_SPACE}" -I scripts/nwn2check.py --json; evil`, shell)).effect,
      ).toBe("deny")
    }
  })
})

// ---------------------------------------------------------------------------
// Proposed-fix shapes, validated against the real scanner + matcher
// (patterns Agent 6 can add in prompts.ts / hybrid_pool fallback)
// ---------------------------------------------------------------------------

describe("proposed additional allow patterns (validated, not yet in prompts.ts)", () => {
  function augmented(rs: Permission.Ruleset, extra: Array<[string, string]>): Permission.Ruleset {
    return [
      ...rs,
      ...extra.map(([action, resource]) => ({ action, resource, effect: "allow" as const })),
    ] as Permission.Ruleset
  }

  test("`& <py> <script> [*]` allows the PowerShell form and nothing else", async () => {
    const py = DISPLAY_SPACE_QUOTED
    const rs = augmented(rsSpaceQuoted(), [
      ["shell", `& ${py} scripts/nwn2check.py`],
      ["shell", `& ${py} scripts/nwn2check.py *`],
      ["shell", `& ${py} scripts/nwn2lint.py`],
      ["shell", `& ${py} scripts/nwn2lint.py *`],
      ["bash", `& ${py} scripts/nwn2check.py`],
      ["bash", `& ${py} scripts/nwn2check.py *`],
      ["bash", `& ${py} scripts/nwn2lint.py`],
      ["bash", `& ${py} scripts/nwn2lint.py *`],
    ])
    for (const shell of [PWSH, POWERSHELL]) {
      expect((await scanned(rs, `& "${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, shell)).effect).toBe("allow")
      expect((await scanned(rs, `& "${PY_SPACE}" -I scripts/nwn2check.py --json; evil`, shell)).effect).toBe("deny")
      expect((await scanned(rs, `& evil`, shell)).effect).toBe("deny")
      expect(
        (await scanned(rs, `& "${PY_SPACE}" -I scripts/nwn2check.py --src $(evil) --json`, shell)).effect,
      ).toBe("deny")
    }
    // bash still cannot run the & form and the scanner stays opaque -> deny.
    expect(
      (await scanned(rs, `& "${PY_SPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, BASH_EXE)).effect,
    ).toBe("deny")
  })

  test("quoted variants for the no-space path and single-quote variant for the space path", async () => {
    const rsNoQ = augmented(rsNospace(), [
      ["shell", `"${PY_NOSPACE}" -I scripts/nwn2check.py *`],
      ["shell", `'${PY_NOSPACE}' -I scripts/nwn2check.py *`],
    ])
    expect(
      (await scanned(rsNoQ, `"${PY_NOSPACE}" -I scripts/nwn2check.py ${CHECK_ARGS}`, BASH_EXE)).effect,
    ).toBe("allow")
    expect(
      (await scanned(rsNoQ, `'${PY_NOSPACE}' -I scripts/nwn2check.py ${CHECK_ARGS}`, BASH_EXE)).effect,
    ).toBe("allow")

    const rsSpQ = augmented(rsSpaceQuoted(), [
      ["shell", `'${PY_SPACE}' -I scripts/nwn2check.py *`],
      ["shell", `'${PY_SPACE}' -I scripts/nwn2lint.py *`],
    ])
    expect(
      (await scanned(rsSpQ, `'${PY_SPACE}' -I scripts/nwn2check.py ${CHECK_ARGS}`, BASH_EXE)).effect,
    ).toBe("allow")
    expect(
      (await scanned(rsSpQ, `'${PY_SPACE}' -I scripts/nwn2check.py ${CHECK_ARGS}; evil`, BASH_EXE)).effect,
    ).toBe("deny")
  })

  test("a trailing `*>*` deny (after the allows) confines redirects without breaking the checker", async () => {
    const rs: Permission.Ruleset = [
      ...rsNospace(),
      { action: "shell", resource: "*>*", effect: "deny" },
      { action: "bash", resource: "*>*", effect: "deny" },
    ] as Permission.Ruleset
    for (const shell of ALL_SHELLS) {
      expect((await scanned(rs, check(PY_NOSPACE), shell)).effect).toBe("allow")
      expect(
        (await scanned(rs, `${PY_NOSPACE} -I scripts/nwn2check.py --json > C:/evil/out.txt`, shell)).effect,
      ).toBe("deny")
      expect(
        (await scanned(rs, `${PY_NOSPACE} -I scripts/nwn2check.py --json >> ../escape.txt`, shell)).effect,
      ).toBe("deny")
    }
  })
})

// ---------------------------------------------------------------------------
// Read/edit rules on Windows-shaped resources
// ---------------------------------------------------------------------------

describe("read/edit resources on Windows paths", () => {
  const rs = buildAesirSessionPermissions({
    workspaceDir: WS,
    unitDir: `${WS}\\decomp\\packs\\nwn2main.exe\\0x00401230`,
    sourcePath: `${WS}\\decomp\\src\\nwn2main.exe\\0x00401230.cpp`,
    python: DISPLAY_NOSPACE,
  })

  test("drive-letter `?:/*` deny sits alongside `/*` so absolute C:/ read resources deny", () => {
    // prompts.ts now appends `?:/*` deny alongside `/*` for read/glob/grep
    // (defense in depth: `?` compiles to any single char, so `^.:/.*$` matches
    // drive paths). The external_directory deny remains the primary gate.
    for (const action of ["read", "glob", "grep"]) {
      expect(hasRule(rs, action, "?:/*", "deny")).toBe(true)
      expect(eff(rs, action, "C:/Windows/win.ini")).toBe("deny")
      expect(eff(rs, action, "C:\\evil\\secret.txt")).toBe("deny")
      expect(eff(rs, action, "/etc/passwd")).toBe("deny")
    }
    expect(eff(rs, "external_directory", "C:/Windows/win.ini")).toBe("deny")
    expect(eff(rs, "external_directory", "C:/evil/*")).toBe("deny")
    // Relative (in-workspace) resources are the normal leaf presentation.
    expect(eff(rs, "read", "decomp/packs/nwn2main.exe/0x00401230/types.h")).toBe("allow")
    expect(eff(rs, "read", "decomp\\packs\\nwn2main.exe\\0x00401230\\types.h")).toBe("allow")
  })

  test("edit: relative + backslash-relative source allow; absolute source is currently deny", () => {
    expect(eff(rs, "edit", "decomp/src/nwn2main.exe/0x00401230.cpp")).toBe("allow")
    expect(eff(rs, "edit", "decomp\\src\\nwn2main.exe\\0x00401230.cpp")).toBe("allow")
    // Absolute pack file matches the absolute unitDir allow pattern.
    expect(
      eff(
        rs,
        "edit",
        "C:/Users/KC187/AppData/Local/AesirContributor/workspace/decomp/packs/nwn2main.exe/0x00401230/types.h",
      ),
    ).toBe("allow")
    // Absolute *source* file: only the relative sourceResource pattern
    // exists, and the source is not under unitDir -> deny. The edit leaf
    // presents Location-relative resources for internal paths, so the
    // normal flow is unaffected; pinned for visibility.
    expect(
      eff(
        rs,
        "edit",
        "C:/Users/KC187/AppData/Local/AesirContributor/workspace/decomp/src/nwn2main.exe/0x00401230.cpp",
      ),
    ).toBe("deny")
    expect(eff(rs, "edit", "C:/evil/x.cpp")).toBe("deny")
    expect(eff(rs, "edit", "decomp/src/nwn2main.exe/0x00401230.cpp/../evil.cpp")).toBe("deny")
  })
})

// ---------------------------------------------------------------------------
// ShellSelect: how the `shell` tool is actually launched on win32
// ---------------------------------------------------------------------------

describe("ShellSelect name/ps/args per shell family (host-independent)", () => {
  test("bash.exe paths are posix shells invoked with -c", () => {
    for (const shell of [BASH_EXE, "C:/Program Files/Git/bin/bash.exe", "/bin/bash"]) {
      expect(ShellSelect.name(shell)).toBe("bash")
      expect(ShellSelect.ps(shell)).toBe(false)
      expect(ShellSelect.args(shell, "CMD")).toEqual(["-c", "CMD"])
    }
  })

  test("pwsh/powershell are PowerShell invoked with -Command", () => {
    for (const shell of [PWSH, POWERSHELL, "pwsh"]) {
      expect(ShellSelect.ps(shell)).toBe(true)
      expect(ShellSelect.args(shell, "CMD")).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "CMD"])
    }
    expect(ShellSelect.name(PWSH)).toBe("pwsh")
    expect(ShellSelect.name(POWERSHELL)).toBe("powershell")
  })

  test("cmd.exe is invoked with /c (last-resort fallback in win() ordering)", () => {
    expect(ShellSelect.name(CMD_EXE)).toBe("cmd")
    expect(ShellSelect.args(CMD_EXE, "CMD")).toEqual(["/c", "CMD"])
  })
})

// ---------------------------------------------------------------------------
// hybrid_pool fallback builders: no double -I when display already carries -I
// ---------------------------------------------------------------------------

describe("hybrid_pool fallback builders", () => {
  test("fallback does not append a second -I to a display that already ends in -I", () => {
    const rs = defaultBuildAesirSessionPermissions({
      binary: "nwn2main.exe",
      unit: "0x00401230",
      agentId: "a1",
      workspace: WS,
      workspaceDir: WS,
      cwd: WS,
      packDir: `${WS}\\pack`,
      workDir: `${WS}\\work`,
      unitDir: `${WS}\\work`,
      scratchDir: `${WS}\\work`,
      outputDir: `${WS}\\work`,
      sourcePath: `${WS}\\src\\x.cpp`,
      mcpServerName: "aesir",
      mcpServer: "aesir",
      python: DISPLAY_NOSPACE,
    } as never)
    // The fallback now dedupes like prompts.ts pythonPrefix: a display that
    // already ends in ` -I` is used verbatim (single -I in prompt + patterns),
    // so the clean single-`-I` command a model emits is allowed.
    expect(hasRule(rs as Permission.Ruleset, "shell", `${DISPLAY_NOSPACE} scripts/nwn2check.py *`, "allow")).toBe(
      true,
    )
    expect(
      hasRule(rs as Permission.Ruleset, "shell", `${DISPLAY_NOSPACE} -I scripts/nwn2check.py *`, "allow"),
    ).toBe(false)
    expect(hasRule(rs as Permission.Ruleset, "shell", "*>*", "deny")).toBe(true)
    const out = defaultBuildUnitSolvePrompt({
      binary: "nwn2main.exe",
      unit: "0x00401230",
      sourcePath: `${WS}\\src\\x.cpp`,
      packFiles: [],
      python: DISPLAY_NOSPACE,
    } as never) as { system?: string; prompt: string }
    const text = `${out.system ?? ""}\n${out.prompt}`
    expect(text).toContain(`${DISPLAY_NOSPACE} scripts/nwn2check.py`)
    expect(text).not.toContain("-I -I")
    expect(eff(rs as Permission.Ruleset, "shell", check(PY_NOSPACE))).toBe("allow")
    expect(eff(rs as Permission.Ruleset, "shell", `${check(PY_NOSPACE)} > C:/evil/out.txt`)).toBe("deny")
  })
})
