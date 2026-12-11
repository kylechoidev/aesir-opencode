import { describe, expect, test } from "bun:test"
// bun:test types come from the server tsconfig ("types": ["bun"]); this
// pragma keeps editor/tsc resolution honest outside the project build.
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { buildAesirSessionPermissions, buildUnitSolvePrompt } from "../../src/aesir/prompts"
import type { Permission } from "@opencode/schema/permission"

const AGENT_ID = "desktop-ab12-deadbeef-w1"

function baseParams() {
  return {
    binary: "nwn2main.exe",
    unit: "0x00401230",
    address: "0x00401230",
    size: 184,
    packDir: "/ws/decomp/packs/nwn2main.exe/0x00401230",
    sourcePath: "/ws/decomp/src/nwn2main.exe/0x00401230.cpp",
    agentId: AGENT_ID,
    python: "python3",
  }
}

function effect(
  ruleset: Permission.Ruleset,
  action: string,
  resource: string,
): Permission.Effect {
  // PermissionPolicy.evaluate takes a Policy (not a bare ruleset) and
  // (policy, action, resource) argument order; fromRules() wraps the array.
  return PermissionPolicy.evaluate(PermissionPolicy.fromRules(ruleset), action, resource).effect
}

function hasRule(
  ruleset: Permission.Ruleset,
  action: string,
  resource: string,
  effect: Permission.Effect,
): boolean {
  return ruleset.some((r) => r.action === action && r.resource === resource && r.effect === effect)
}

// ---------------------------------------------------------------------------
// buildUnitSolvePrompt
// ---------------------------------------------------------------------------

describe("buildUnitSolvePrompt", () => {
  test("embeds binary, unit address, size, pack dir, source file, and exact agent_id", () => {
    const prompt = buildUnitSolvePrompt(baseParams())
    expect(prompt).toContain("nwn2main.exe")
    expect(prompt).toContain("0x00401230")
    expect(prompt).toContain("184")
    expect(prompt).toContain("/ws/decomp/packs/nwn2main.exe/0x00401230")
    expect(prompt).toContain("/ws/decomp/src/nwn2main.exe/0x00401230.cpp")
    // The exact model-scoped agent_id from the controller, embedded verbatim.
    expect(prompt).toContain(AGENT_ID)
    expect(prompt).toContain(`agent_id: ${AGENT_ID}`)
    expect(prompt).toContain(`agent_id ${AGENT_ID}`)
    // Function name derived from the address.
    expect(prompt).toContain("FUN_00401230")
  })

  test("embeds exact nwn2check and nwn2lint commands", () => {
    const prompt = buildUnitSolvePrompt(baseParams())
    expect(prompt).toContain(
      "python3 -I scripts/nwn2check.py --binary nwn2main.exe --unit 0x00401230 --src /ws/decomp/src/nwn2main.exe/0x00401230.cpp --listing --json",
    )
    expect(prompt).toContain(
      "python3 -I scripts/nwn2check.py --binary nwn2main.exe --unit 0x00401230 --src /ws/decomp/src/nwn2main.exe/0x00401230.cpp --probe-flags --json",
    )
    expect(prompt).toContain(
      "python3 -I scripts/nwn2lint.py --binary nwn2main.exe --unit 0x00401230 --src /ws/decomp/src/nwn2main.exe/0x00401230.cpp --json",
    )
  })

  test("states VC++ 2005 SP1 byte-match, inline-asm ban, Q1-Q15, and comment rules", () => {
    const prompt = buildUnitSolvePrompt(baseParams())
    expect(prompt).toContain("VC++ 2005 SP1")
    expect(prompt).toContain("byte-for-byte")
    expect(prompt).toContain("MATCH-BYTES")
    expect(prompt).toContain("No inline asm")
    expect(prompt).toContain("__asm")
    expect(prompt).toContain("Q1-Q15")
    expect(prompt.toLowerCase()).toContain("never mention ai")
  })

  test("instructs save_draft for >=50% assists and submit (with verdict) on MATCH-BYTES; no attempt tool", () => {
    const prompt = buildUnitSolvePrompt(baseParams())
    // The live MCP gateway exposes no `attempt` tool (R5 P0-1): the prompt
    // must say so explicitly instead of directing models to a dead call.
    expect(prompt).toContain("no attempt tool")
    expect(prompt).toContain("save_draft")
    expect(prompt).toContain(">=50%")
    expect(prompt).toContain("submit")
    expect(prompt).toContain("MATCH-BYTES")
    // R5 P1-3: submit must carry the verbatim checker verdict object.
    expect(prompt).toContain("verdict")
    expect(prompt).toContain("src_sha256")
  })

  test("a different agent_id changes only the identity, never a hardcoded id", () => {
    const other = "laptop-9f8e7d6c-w3"
    const prompt = buildUnitSolvePrompt({ ...baseParams(), agentId: other })
    expect(prompt).toContain(other)
    expect(prompt).not.toContain(AGENT_ID)
  })

  test("snake_case agent_id alias is honoured", () => {
    const { agentId: _agentId, ...rest } = baseParams()
    const prompt = buildUnitSolvePrompt({ ...rest, agent_id: "snake-case-id-w2" })
    expect(prompt).toContain("snake-case-id-w2")
  })

  test("python argv prefix (already containing -I) is not double-suffixed", () => {
    const prompt = buildUnitSolvePrompt({
      ...baseParams(),
      python: ["/opt/aesir/python/python3", "-I"],
    })
    expect(prompt).toContain("/opt/aesir/python/python3 -I scripts/nwn2check.py")
    expect(prompt).not.toContain("-I -I")
  })

  test("missing required fields fail closed", () => {
    expect(() => buildUnitSolvePrompt({ ...baseParams(), agentId: "" })).toThrow("agentId")
    expect(() => buildUnitSolvePrompt({ ...baseParams(), binary: "" })).toThrow("binary")
    expect(() => buildUnitSolvePrompt({ ...baseParams(), sourcePath: "" })).toThrow("sourcePath")
  })

  test("quotes spaced sourcePath in check/lint commands and includes sandbox & relative #include guidance (P0-B)", () => {
    const prompt = buildUnitSolvePrompt({
      ...baseParams(),
      sourcePath: "C:\\Users\\John Doe\\workspace\\decomp\\nwn2server\\0x42e040.cpp",
    })
    expect(prompt).toContain('--src "C:\\Users\\John Doe\\workspace\\decomp\\nwn2server\\0x42e040.cpp"')
    expect(prompt).toContain("Sandbox:")
    expect(prompt).toContain("never hardcode an absolute disk path in #include")
  })

  test("zero Meta Ember restriction text anywhere in the prompt", () => {
    const prompt = buildUnitSolvePrompt(baseParams())
    const lower = prompt.toLowerCase()
    expect(lower).not.toContain("meta")
    expect(lower).not.toContain("promo")
    expect(lower).not.toContain("cutoff")
    expect(lower).not.toContain("restriction")
    expect(lower).not.toContain("hard_cutoff")
    expect(lower).not.toContain("reasoning_effort")
    expect(lower).not.toContain("auto-stop")
  })
})

// ---------------------------------------------------------------------------
// buildAesirSessionPermissions
// ---------------------------------------------------------------------------

describe("buildAesirSessionPermissions", () => {
  const WS = "/ws"
  const UNIT = "/ws/decomp/packs/nwn2main.exe/0x00401230"
  const SRC = "/ws/decomp/src/nwn2main.exe/0x00401230.cpp"

  function ruleset() {
    return buildAesirSessionPermissions({
      workspaceDir: WS,
      unitDir: UNIT,
      sourcePath: SRC,
      python: "python3",
    })
  }

  test("allows read/glob/grep inside the workspace, denies absolute and traversal", () => {
    const rs = ruleset()
    for (const action of ["read", "glob", "grep"]) {
      expect(hasRule(rs, action, "*", "allow")).toBe(true)
      expect(effect(rs, action, "decomp/packs/nwn2main.exe/0x00401230/types.h")).toBe("allow")
      expect(effect(rs, action, "include/nwn2/foo.h")).toBe("allow")
      expect(effect(rs, action, "/etc/passwd")).toBe("deny")
      // A relative resource is by construction inside the workspace.
      expect(effect(rs, action, "decomp/..%2Fevil")).toBe("deny")
      expect(effect(rs, action, "decomp/../../etc/passwd")).toBe("deny")
    }
  })

  test("allows edit/write only inside the unit scratch dir; traversal and outside denied", () => {
    const rs = ruleset()
    for (const action of ["edit", "write"]) {
      expect(hasRule(rs, action, "*", "deny")).toBe(true)
      expect(
        hasRule(rs, action, "decomp/packs/nwn2main.exe/0x00401230/*", "allow"),
      ).toBe(true)
      expect(
        effect(rs, action, "decomp/packs/nwn2main.exe/0x00401230/types.h"),
      ).toBe("allow")
      expect(
        effect(rs, action, "/ws/decomp/packs/nwn2main.exe/0x00401230/types.h"),
      ).toBe("allow")
      // The exact claimed source file is editable.
      expect(effect(rs, action, "decomp/src/nwn2main.exe/0x00401230.cpp")).toBe("allow")
      // Everything else is denied.
      expect(effect(rs, action, "decomp/src/other.cpp")).toBe("deny")
      expect(effect(rs, action, "scripts/nwn2check.py")).toBe("deny")
      expect(effect(rs, action, "/ws/scripts/nwn2check.py")).toBe("deny")
      expect(effect(rs, action, "/etc/passwd")).toBe("deny")
      // Traversal escapes are denied despite the scoped allow.
      expect(
        effect(rs, action, "decomp/packs/nwn2main.exe/0x00401230/../../evil.cpp"),
      ).toBe("deny")
      expect(hasRule(rs, action, "*..*", "deny")).toBe(true)
      // The traversal deny must come AFTER the scoped allow (last match wins).
      const allowIdx = rs.findIndex(
        (r) =>
          r.action === action &&
          r.resource === "decomp/packs/nwn2main.exe/0x00401230/*" &&
          r.effect === "allow",
      )
      const denyIdx = rs.findIndex(
        (r) => r.action === action && r.resource === "*..*" && r.effect === "deny",
      )
      expect(allowIdx).toBeGreaterThanOrEqual(0)
      expect(denyIdx).toBeGreaterThan(allowIdx)
    }
  })

  test("allows only nwn2check/nwn2lint bash (and shell alias); everything else denied", () => {
    const rs = ruleset()
    const checkFull =
      "python3 -I scripts/nwn2check.py --binary nwn2main.exe --unit 0x00401230 --src decomp/src/nwn2main.exe/0x00401230.cpp --listing --json"
    const lintFull =
      "python3 -I scripts/nwn2lint.py --binary nwn2main.exe --unit 0x00401230 --src decomp/src/nwn2main.exe/0x00401230.cpp --json"
    expect(hasRule(rs, "bash", "python3 -I scripts/nwn2check.py *", "allow")).toBe(true)
    expect(hasRule(rs, "bash", "python3 -I scripts/nwn2lint.py *", "allow")).toBe(true)
    expect(hasRule(rs, "bash", "*", "deny")).toBe(true)
    for (const action of ["bash", "shell"]) {
      expect(effect(rs, action, checkFull)).toBe("allow")
      expect(effect(rs, action, lintFull)).toBe("allow")
      expect(effect(rs, action, "python3 -I scripts/nwn2check.py --doctor --json")).toBe("allow")
      // The bare script invocation matches too (trailing " *" is optional).
      expect(effect(rs, action, "python3 -I scripts/nwn2check.py")).toBe("allow")
      // Arbitrary commands are denied.
      expect(effect(rs, action, "rm -rf /")).toBe("deny")
      expect(effect(rs, action, "curl https://example.com/x")).toBe("deny")
      expect(effect(rs, action, "ls -la")).toBe("deny")
      expect(effect(rs, action, "cat /etc/passwd")).toBe("deny")
      expect(effect(rs, action, "git status")).toBe("deny")
      // The universal `* deny` (`.*` matches every command) must precede the
      // scoped allows under last-match-wins, or it would shadow them.
      const denyIdx = rs.findIndex(
        (r) => r.action === action && r.resource === "*" && r.effect === "deny",
      )
      const allowIdx = rs.findIndex(
        (r) =>
          r.action === action &&
          r.resource === "python3 -I scripts/nwn2check.py *" &&
          r.effect === "allow",
      )
      expect(denyIdx).toBeGreaterThanOrEqual(0)
      expect(allowIdx).toBeGreaterThan(denyIdx)
    }
  })

  test("denies webfetch, websearch, external_directory, doom_loop, and skill", () => {
    const rs = ruleset()
    for (const action of ["webfetch", "websearch", "external_directory", "doom_loop", "skill"]) {
      expect(hasRule(rs, action, "*", "deny")).toBe(true)
      expect(effect(rs, action, "*")).toBe("deny")
      expect(effect(rs, action, "https://example.com")).toBe("deny")
      expect(effect(rs, action, "/etc/*")).toBe("deny")
    }
  })

  test("allows only unit-solving Aesir MCP tools (save_draft, submit, giveup) and denies other coordinator tools", () => {
    const rs = ruleset()
    expect(hasRule(rs, "aesir_*", "*", "deny")).toBe(true)
    expect(hasRule(rs, "nwn2_*", "*", "deny")).toBe(true)
    expect(effect(rs, "aesir_save_draft", "*")).toBe("allow")
    expect(effect(rs, "aesir_submit", "*")).toBe("allow")
    expect(effect(rs, "aesir_giveup", "*")).toBe("allow")
    expect(effect(rs, "nwn2_save_draft", "*")).toBe("allow")
    expect(effect(rs, "nwn2_submit", "*")).toBe("allow")
    expect(effect(rs, "nwn2_giveup", "*")).toBe("allow")
    // Other coordinator tools (attempt, claim, admin, banked resets) are denied.
    expect(effect(rs, "aesir_attempt", "*")).toBe("deny")
    expect(effect(rs, "nwn2_attempt", "*")).toBe("deny")
    expect(effect(rs, "nwn2_claim", "*")).toBe("deny")
  })

  test("every action is either explicitly allowed or denied (nothing falls through to ask)", () => {
    const rs = ruleset()
    const actions = [
      "read",
      "glob",
      "grep",
      "edit",
      "write",
      "patch",
      "bash",
      "shell",
      "webfetch",
      "websearch",
      "external_directory",
      "doom_loop",
      "skill",
      "question",
      "task",
      "execute",
      "aesir_attempt",
      "nwn2_submit",
    ]
    for (const action of actions) {
      expect(effect(rs, action, "anything/at/all")).not.toBe("ask")
      expect(effect(rs, action, "*")).not.toBe("ask")
    }
  })

  test("is a valid Permission.Ruleset: well-formed rules only", () => {
    const rs = ruleset()
    expect(Array.isArray(rs)).toBe(true)
    expect(rs.length).toBeGreaterThan(0)
    for (const rule of rs) {
      expect(Object.keys(rule).sort()).toEqual(["action", "effect", "resource"])
      expect(typeof rule.action).toBe("string")
      expect(rule.action.length).toBeGreaterThan(0)
      expect(typeof rule.resource).toBe("string")
      expect(["allow", "deny"]).toContain(rule.effect)
    }
  })

  test("different unit dir produces a different scoped ruleset (no hardcoded paths)", () => {
    const a = buildAesirSessionPermissions({
      workspaceDir: "/ws",
      unitDir: "/ws/decomp/packs/nwn2main.exe/0x1",
      python: "python3",
    })
    const b = buildAesirSessionPermissions({
      workspaceDir: "/ws",
      unitDir: "/ws/decomp/packs/nwn2server.exe/0x2",
      python: "python3",
    })
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b))
    expect(hasRule(a, "edit", "decomp/packs/nwn2main.exe/0x1/*", "allow")).toBe(true)
    expect(hasRule(b, "edit", "decomp/packs/nwn2server.exe/0x2/*", "allow")).toBe(true)
    expect(effect(a, "edit", "decomp/packs/nwn2server.exe/0x2/x.cpp")).toBe("deny")
  })

  test("custom python prefix flows into the allow rules and the prompt stays in sync", () => {
    const options = {
      workspaceDir: "/ws",
      unitDir: UNIT,
      sourcePath: SRC,
      python: "/opt/aesir/python/python3",
    }
    const rs = buildAesirSessionPermissions(options)
    expect(hasRule(rs, "bash", "/opt/aesir/python/python3 -I scripts/nwn2check.py *", "allow")).toBe(
      true,
    )
    const prompt = buildUnitSolvePrompt({ ...baseParams(), python: options.python })
    expect(prompt).toContain("/opt/aesir/python/python3 -I scripts/nwn2check.py --binary")
  })

  test("requires some scoping input", () => {
    expect(() => buildAesirSessionPermissions({})).toThrow("unitDir")
    expect(() => buildAesirSessionPermissions({ python: "python3" })).toThrow("unitDir")
  })

  // P0-1 regression: the script path appearing as a later argument must NOT
  // allow an arbitrary command. No `*${script}` suffix patterns may exist.
  test("smuggled script substrings and shell metachains are denied (P0-1 regression)", () => {
    const rs = ruleset()
    for (const action of ["bash", "shell"]) {
      // Audit P0-1 exact bypasses (Appendix A live-verified):
      expect(effect(rs, action, `python3 -c "import os;os.system('id')" scripts/nwn2check.py x`)).toBe("deny")
      expect(effect(rs, action, "cp work/evil.py scripts/nwn2check.py")).toBe("deny")
      expect(effect(rs, action, "echo hi scripts/nwn2check.py")).toBe("deny")
      expect(effect(rs, action, "echo hi scripts/nwn2lint.py there")).toBe("deny")
      // Chained compounds: the FIRST subcommand is what the permission layer
      // sees (`rm x; python3 …` is denied because `rm` doesn't match). A
      // checker-*first* compound (`python3 …; rm …`) is allowed BY DESIGN at
      // this layer — the shell scanner splits and every subcommand must
      // match, so `rm -rf /` as a second subcommand is denied there
      // (packages/core/src/shell/permissions.ts). We don't re-model that
      // split here; we pin the single-invocation smuggles above.
    }
    // No wildcard-prefixed shell allow may exist at all.
    for (const rule of rs) {
      if ((rule.action === "bash" || rule.action === "shell") && rule.effect === "allow") {
        expect(rule.resource.startsWith("*")).toBe(false)
      }
    }
    // The legitimate anchored forms still allow.
    for (const action of ["bash", "shell"]) {
      expect(effect(rs, action, "python3 -I scripts/nwn2check.py --binary b --unit u --src s --json")).toBe("allow")
      expect(effect(rs, action, "python3 -I scripts/nwn2lint.py --binary b --unit u --src s --json")).toBe("allow")
    }
  })

  test("zero Meta Ember restriction text anywhere in the ruleset", () => {
    const blob = JSON.stringify(ruleset()).toLowerCase()
    expect(blob).not.toContain("meta")
    expect(blob).not.toContain("promo")
    expect(blob).not.toContain("cutoff")
    expect(blob).not.toContain("restriction")
    expect(blob).not.toContain("hard_cutoff")
  })
})
