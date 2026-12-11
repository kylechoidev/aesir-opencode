# 03 — Aesir Hybrid Loop: Protocol & Worker-Pool Design Spec (TypeScript)

> **Status:** Implementation-ready. **Audience:** backend implementer (Node/Bun/TypeScript service inside
> the Aesir-OpenCode fork), Web-UI skin implementer, reviewer.
> **Supersedes (functionally, not politically):** the Python reference implementation in
> `Neverwinter-Nights-2-Reverse-Engineering/tools/aesir_contrib_app/{worker,coord_client,gog_detect}.py`
> and `tools/aesir_coord/{api,accounts}.py`. Every Python behaviour cited below was verified against
> those files; divergences are called out explicitly.
> **Principle in one sentence:** a thin, deterministic **Controller** owns all coordinator I/O, setup,
> and claim lifecycle; each unit of work is executed by **one fresh OpenCode session** (`1 unit = 1
> fresh session`) armed with the claimed pack, a concise decomp prompt, the Aesir MCP server, and
> locked-down tools — so the model gets real compiler feedback instead of blind text generation.

---

## 0. Source-of-truth map (Python → TypeScript)

| Concern | Python reference | TS module in this spec |
|---|---|---|
| `agent_id` regex + `agent_model` 409 | `aesir_coord/accounts.py:180`, `api.py:1373-1378,2940-2943,3534-3537`, `test_api.py:189-193` | §1 `src/aesir/agent-id.ts` |
| GoG detection / SHA-256 / staging | `aesir_contrib_app/gog_detect.py` (whole file), `aesir_coord/known_binaries.json` | §2 `src/aesir/gog-detect.ts`, `known-binaries.ts` |
| Kit download + safe extract | `coord_client.py:219-351` (`_safe_extract_tar_gz`, `_validate_kit_url`, `ensure_kit`) | §3.2 `src/aesir/kit.ts` |
| VC++ 2005 SP1 setup + doctor | `app.py:1019-1093` (`_bg_auto_setup`), kit `scripts/setup_toolchain.py`, `scripts/nwn2check.py` | §3.3 `src/aesir/toolchain.ts`, `python-runtime.ts` |
| Bundled Python resolution | `worker.py:1168-1172` (`_py_cmd`, `sys.frozen` → `--aesir-exec`), `__main__.py`, `__init__.py:16-19` | §3.1 `src/aesir/python-runtime.ts` |
| Device-code pairing | `coord_client.py:92-96`, `app.py:1095-1155`, `web/agents.md:76-99` | §4 `src/aesir/pairing.ts` |
| Worker pool sizing / band pick / claim / giveup / stale recovery | `worker.py:748-752,1298-1436,1458-1605,2013-2120` | §5 `src/aesir/controller.ts`, `pool.ts` |
| Solver prompt (rules + playbook + feedback loop) | `worker.py:21-245,547-613,899-960` | §5.4 `src/aesir/prompts.ts` |
| Onboarding narrative / endpoint inventory | `web/agents.md` Steps 1–4 | §6 (REST/SSE contract) |

**Non-goals.** This spec does not redesign the coordinator, the kit contents, `nwn2check.py` /
`nwn2lint.py` semantics, or the MCP tool schemas. It ports the *client* faithfully and fixes the
three Python defects listed in §0.1.

### 0.1 Python defects this spec deliberately fixes

1. **Fixed `agent_id` (`"aesir-gui"`) + model switching ⇒ permanent `409 agent_model`.**
   The coordinator binds `(agent → model)` on first `register()` and *never* rebinds
   (`api.py:2941-2943`, proven by `test_agent_keeps_its_model`). The Python GUI hard-codes
   `agent_id="aesir-gui"` (`coord_client.py:140`, `worker.py:977,2016`), so switching provider/model
   in the UI poisons every subsequent claim for that account. §1 derives a *new* `agent_id` per
   `(provider, model)` deterministically — no user action, no 409.
2. **Meta Ember promo auto-stop.** `providers.py:51-70,305-314` hard-codes
   `META_PROMO_CUTOFF_UTC` and `check_promo_cutoff()` aborts the pool past it. The HYBRID
   instruction for this fork is explicit: **zero restrictions on Meta Ember** — no promo cutoff, no
   auto-stop date, no special-casing. §5.6.
3. **Blind solver loop.** Python `ContributorWorker` calls a raw chat-completion API, extracts a
   ```` ```cpp ```` block, compiles it itself, and feeds back a truncated diff
   (`worker.py:1654-1967`). The model never sees the filesystem, never runs the checker, and wastes
   attempts on one-shot guesses. The hybrid loop instead gives the OpenCode session first-class
   `edit`/`bash`/`read` + MCP tools (§5.3–5.5), which is the single largest quality lever available.

### 0.2 Global invariants (enforced everywhere below)

- **BYOB:** original GoG binaries are *read/hashed/copied locally only*. They are never uploaded,
  never sent to the coordinator, and never embedded in any request body. The only uploads are
  (a) capability attestations, (b) decompiled C++ source, (c) checker verdict JSON, (d) near-miss
  drafts. (`gog_detect.py:84-85`, `web/agents.md:5,11-18`.)
- **Determinism:** every derived identity (`agent_id`, idempotency keys) is a pure function of its
  inputs — restart-safe, testable, no randomness except UUIDv4 idempotency keys for *band* claims.
- **Fail-closed staging:** kit archives and game binaries are SHA-256-verified *before* use; unsafe
  tar members abort the whole install (§3.2), mismatched game binaries are never staged (§2).
- **Zero-penalty giveup:** `POST /api/v1/giveup` is never rate-limited coordinator-side and must be
  attempted on *every* abnormal exit path (Stop, crash, timeout, pool fatal). Lapsed leases are the
  only penalised abandonment (>6 lapsed **and** >25% of finished claims in 24 h ⇒ 3 h pause;
  `web/agents.md:147`, `api.py:2868-2880`).

---

## 1. Deterministic, model-scoped `agent_id`

### 1.1 Coordinator contract (verified)

```python
# accounts.py:180  — note the true server limit is 64, NOT 32 (see §1.4)
AGENT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
# api.py:1373-1378 — error message text claims "1-32 characters" (stale copy; regex allows 64)
# api.py:2852-2853 — model: str, 1..64 chars
# api.py:2940-2943 / 3534-3537 — register(agent, model, "aesir-api") → mc.Refused ⇒ 409 agent_model
```

Behavioural consequences the client must respect:

| Rule | Source | Client implication |
|---|---|---|
| `(handle, agent_id)` is permanently bound to the first `model` ever registered | `test_agent_keeps_its_model` | A new `(provider, model)` **must** use a new `agent_id`. Never reuse. |
| One live claim per `agent_id` (`409 agent_busy`) | `api.py:2931-2935` | Pool of N workers ⇒ N distinct `agent_id`s (`-w1..-wN`). |
| `start_here` attests `(verified_binaries, verified_toolchains)` **per `agent_id`** (`_agent_session`) | `api.py:2882-2898` | `--report-caps --agent-id <id>` and every later claim **must** use the same id; switching model ⇒ re-run `start_here` under the new id. Claims for unattested binary/toolchain ⇒ `403 unverified_*`. |
| Resume semantics: re-claiming the same `(binary, unit)` with the same `agent_id` returns the *same* pack with `resumed:true` | `api.py:2904-2909` | Controller may safely retry a claim after a transient failure without leaking a second claim. |

### 1.2 Derivation algorithm (normative)

```
agent_id(providerId, modelId, hostname, workerIndex):
  host  = sanitize(hostname)                       # §1.2.1
  mtag  = sha256(`${providerId}:${normalizedModel}`).hex.slice(0, 8)   # §1.2.2
  id    = `${host}-${mtag}-w${workerIndex}`        # §1.2.3, workerIndex is 1-based
  assert /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(id) && id.length <= 32
```

`agent_id` is therefore a pure function of `(hostname, providerId, modelId, workerIndex)`:
identical across restarts on the same machine+model (so `start_here` attestation and stale-claim
recovery keep working), different the moment the user switches company or model (so **no
`agent_model` 409 is ever possible** — the new id has never been registered).

#### 1.2.1 `sanitize(hostname)`

```ts
// src/aesir/agent-id.ts
import { createHash } from "node:crypto";
import { hostname } from "node:os";

export const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/; // client-side: <=32 (see §1.4)

/** Lowercase, map every disallowed char to '-', collapse runs, trim '-'/'_' edges. */
export function sanitizeHostname(raw: string): string {
  const s = (raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  return s || "host";
}
```

Keep the result ≤ 16 chars (truncate on a `-` boundary if possible) so the full id fits the
32-char budget in §1.2.3. Empty-after-sanitize ⇒ `"host"`.

#### 1.2.2 Model tag — 8-char `sha256(providerId:normalizedModel)`

`normalizedModel` = `normalizeModelName(providerId, modelId)` (port of
`providers.py:216-223`: trim, strip wrapping quotes/backticks, strip Gemini `models/` prefix),
then lower-cased. The provider prefix is part of the hash input so the *same* model id served by
two companies (`gpt-5-mini` via `openai` vs a custom gateway) still yields different agent ids —
correct, because the coordinator binds the literal `model` string we send, and we send
`` `${providerId}:${normalizedModel}` `` as the claim `model` (truncated to 64 chars,
`api.py:2853`). Hashing the composite we actually send guarantees the tag changes exactly when the
bound model string changes.

```ts
export function normalizeModelName(providerId: string, model: string): string {
  let c = (model ?? "").trim();
  while (c.length >= 2 && c[0] === c[c.length - 1] && `'\"`` ` .includes(c[0])) c = c.slice(1, -1).trim();
  if (providerId === "gemini" && c.toLowerCase().startsWith("models/")) c = c.slice(7).trim();
  return c;
}

export function modelTag(providerId: string, normalizedModel: string): string {
  return createHash("sha256")
    .update(`${providerId}:${normalizedModel.toLowerCase()}`, "utf8")
    .digest("hex")
    .slice(0, 8);
}
```

> ⚠️ The quote-strip loop above is pseudocode-shaped for print density; implement it as
> `while (c.length>=2 && c[0]===c.at(-1) && ["'",'"',"`"].includes(c[0]))`. Unit-test the
> quote/backtick cases (§8).

#### 1.2.3 Assembly + length budget

```ts
export interface AgentIdentity { agentId: string; baseId: string; providerId: string;
  normalizedModel: string; claimModel: string; workerIndex: number; /* 1-based */ }

export function deriveAgentId(opts: {
  providerId: string; modelId: string; workerIndex: number; // 1-based
  hostName?: string;                                        // injectable for tests
}): AgentIdentity {
  const providerId = (opts.providerId || "custom").trim().toLowerCase() || "custom";
  const normalizedModel = normalizeModelName(providerId, opts.modelId || "unspecified") || "unspecified";
  const claimModel = `${providerId}:${normalizedModel}`.slice(0, 64);
  const host = sanitizeHostname(opts.hostName ?? hostname()).slice(0, 16).replace(/[-._]+$/, "") || "host";
  const tag = modelTag(providerId, normalizedModel);
  const w = Math.max(1, Math.trunc(opts.workerIndex) || 1);
  let baseId = `${host}-${tag}`;
  let agentId = `${baseId}-w${w}`;
  // Hard guarantee: <= 32 chars by truncating the host first (tag + suffix are fixed-format).
  const suffix = `-w${w}`;
  const maxBase = 32 - tag.length - 1 /* '-' */ - suffix.length;
  if (baseId.length > maxBase) {
    baseId = `${host.slice(0, Math.max(1, maxBase - tag.length - 1))}-${tag}`;
    agentId = `${baseId}${suffix}`;
  }
  if (!AGENT_ID_RE.test(agentId)) throw new Error(`derived invalid agent_id: ${agentId}`);
  return { agentId, baseId, providerId, normalizedModel, claimModel, workerIndex: w };
}
```

Length arithmetic (worst case): host ≤ 16 + `-` + 8 tag + `-w12` (4) = 29 ≤ 32 ✓. Workers ≥ 100
(`-w100`, 5 chars) ⇒ host truncated to 15 ⇒ 31 ✓. Truncation path is defensive only; assert in tests
for host lengths 0/1/16/32/64 and worker indexes 1/9/12/99/100.

**Examples** (deterministic; verify in unit tests):

| hostname | providerId | model | w | `agent_id` shape |
|---|---|---|---|---|
| `DESKTOP-AB12` | `meta_ember` | `muse-ember-1.1` | 1 | `desktop-ab12-<8hex>-w1` |
| `DESKTOP-AB12` | `openrouter_free` | `meta/muse-ember-1.1:free` | 2 | `desktop-ab12-<other8hex>-w2` |
| `my pc.local` | `anthropic` | `claude-sonnet-4-5` | 1 | `my-pc.local-<8hex>-w1` |

Note `-` and `.` are both legal in the coordinator regex; hostname dots are retained (sanitised
only for *disallowed* chars). The `-w<n>` suffix is always present in the hybrid design — even for
a 1-worker pool — because stale-recovery prefix matching (§1.3) keys off `baseId + "-w"`. (Python
omitted the suffix for single-worker pools, `worker.py:2033`; always-on suffixes simplify recovery.
The pool size is still 1 when `autoWorkerCount` returns 1.)

#### 1.2.4 What "switching never 409s" requires operationally

- The Controller recomputes identities **whenever** `(providerId, modelId)` changes, re-runs
  `nwn2check.py --report-caps --agent-id <newId>` + `POST /api/v1/start_here` for the new id, and
  only then claims. Old claims held under the old id are **not** migrated (the coordinator cannot
  migrate them); §1.3 recovery releases them first if the pool is being restarted under the new
  model. If the user switches model *mid-unit* while a session is live, the Controller must finish
  or `giveup` the current unit under the *old* id before the new id takes its first claim.
- Never persist a user-typed `agent_id` into the derivation. (Allow an expert override env
  `AESIR_AGENT_ID_OVERRIDE` only if it matches `AGENT_ID_RE`; document that overriding forfeits the
  no-409 guarantee.)

### 1.3 Stale-claim recovery on startup (uses each claim's *own* `agent_id`)

Port of `worker.py:1421-1436` (`_release_own_stale_claims`) with one critical fix: Python's
`_safe_giveup` always sends `self.agent_id`, so worker 0 recovering a *sibling's* stale claim sends
the wrong id and the coordinator rejects it (`no_claim`). **Each stale claim must be released with
the `agent_id` recorded on that claim** (`status.claims[].agent_id`), which is exactly why the
request brief mandates it.

```ts
export async function releaseStaleClaims(deps: {
  client: CoordClient; status: AesirStatus; baseId: string; ownAgentId?: string;
  includeSiblings: boolean;               // true only for worker #1 at pool start (Python: worker_index==0)
  log: (msg: string) => void;
}): Promise<number> {
  let released = 0;
  for (const cl of deps.status.claims ?? []) {
    const cid = cl.agent_id ?? "";
    const isOwn = cid === deps.ownAgentId;
    const isSibling = deps.includeSiblings &&
      (cid === deps.baseId || cid.startsWith(`${deps.baseId}-w`));
    if (!(isOwn || isSibling) || !cl.binary || !cl.unit) continue;
    try {
      await deps.client.giveup({
        binary: cl.binary, unit: cl.unit,
        agentId: cid,                                  // ← the claim's OWN id, not ours
        reason: "recovered_stale_client_claim",
      });
      released++;
    } catch (e) { deps.log(`stale-claim release failed for ${cid} ${cl.binary} ${cl.unit}: ${scrub(e)}`); }
  }
  return released;
}
```

Startup sequence (Controller, §5.2): `status()` → `releaseStaleClaims(includeSiblings: workerIndex===1)`
→ emit `account` event → begin claiming. Also invoke single-id recovery (`includeSiblings:false`)
on `409 agent_busy`/`already holds` (≤3 consecutive times, Python `worker.py:1570-1579`).

### 1.4 ⚠️ The "32-char coordinator limit" — discrepancy notice

The task states a 32-char coordinator limit. **Verified server regex allows 64 chars**
(`accounts.py:180`: `{0,63}` after a leading alnum = 64 total); the *"1-32 characters"* text in
`api.py:1377` is stale error copy. This spec nevertheless **enforces ≤ 32 client-side**
(`AGENT_ID_RE` above): it satisfies the brief, satisfies the (incorrect) server message, leaves
headroom if the server ever tightens to its documented text, and keeps ids readable in logs. The
identity scheme must never *depend* on chars 33–64. Flag the stale server message upstream; do not
"fix" it by loosening the client.

---

## 2. GoG NWN2 1.23 detection & staging (BYOB)

Clean TypeScript port of `gog_detect.py`. The detector *verifies*; it never uploads and never
mutates the source folder (`gog_detect.py:84-85`). Staging copies verified files into the writable
workspace `game_data/bin/` so the checker/toolchain (which needs write access, 8.3 paths on
Windows, etc.) never touches the user's install.

### 2.1 Known-binary table

Ship `aesir-assets/known_binaries.json` (verbatim copy of `tools/aesir_coord/known_binaries.json`,
43 lines) as the **authoritative** table; fall back to the embedded `KNOWN_GOG_123_SHA256` subset
(21 entries, `gog_detect.py:15-37`) when the asset is missing, and let the asset file *override*
embeddings key-by-key (Python semantics, `gog_detect.py:90-98`). Keys are install-relative paths
with `/` separators (e.g. `Miles/mssdsp.flt`); lookups are case-insensitive (§2.2).

Core targets (the 8 `vc8_sp1` binaries the doctor gates on, `gog_detect.py:39-48`,
`web/agents.md:15`):

```ts
export const CORE_VC8_FILES = [
  "nwn2main.exe", "nwn2server.exe", "nwn2main_amdxp.exe", "NWN2RulesLib.dll",
  "NWN2_MemoryMgr.dll", "NWN2_MemoryMgr_amdxp.dll", "nwn2scriptcompiler.exe",
  "ServerMonitorConsole.exe",
] as const;
```

Optional (multi-toolchain / display-only; staged if verified, `web/agents.md:16`):
`granny2.dll`, `granny_inspector2.dll`, `grn2gr2.dll`, `mss32.dll`, `binkw32.dll`,
`Miles/*.asi|*.m3d|*.flt` (7 files), plus `nwn2.exe`. A folder is `ok` iff ≥1 core file verifies
(Python requires ≥1, reports `core_count/8`; the doctor is stricter — §3.3 requires all 8 for
`vc8_sp1` attestation).

### 2.2 Core primitives

```ts
// src/aesir/gog-detect.ts
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";

/** Streaming SHA-256 (1 MiB chunks — never slurp a 100 MB exe into RAM). */
export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) h.update(chunk as Buffer);
  return h.digest("hex");
}

/** Resolve `Miles/mssdsp.flt` case-insensitively under `baseDir`; null if any component is absent. */
export async function findCaseInsensitive(baseDir: string, relPath: string): Promise<string | null> {
  let cur = baseDir;
  for (const part of relPath.replaceAll("\\", "/").split("/").filter(Boolean)) {
    try { if (!(await stat(cur)).isDirectory()) return null; } catch { return null; }
    const direct = joinPath(cur, part);
    try { await access(direct); cur = direct; continue; } catch { /* fall through to scan */ }
    let entries: string[]; try { entries = await readdir(cur); } catch { return null; }
    const hit = entries.find(e => e.toLowerCase() === part.toLowerCase());
    if (!hit) return null;
    cur = joinPath(cur, hit);
  }
  try { return (await stat(cur)).isFile() ? cur : null; } catch { return null; }
}
```

(`joinPath` = `node:path.join`; on Windows both separators work. Trim matching outer quotes:
`folder.trim().replace(/^["']+|["']+$/g, "")` loop — port `gog_detect.py:86-89`.)

### 2.3 `verifyGameFolder(folder, knownJsonPath?)`

Port `gog_detect.py:84-205` semantics exactly, including the three-way user messaging:

```ts
export interface VerifyResult {
  ok: boolean; folder: string;
  verified_files: Record<string, string>;   // relPath -> absolute source path
  mismatched_files: string[];                // present but wrong SHA-256
  core_count: number;                        // 0..8
  is_wrong_version: boolean;
  message: string;
  locked_files?: string[];                   // present but unreadable (AV/game running)
}
```

Algorithm:

1. Load table = embedded ∪ asset JSON `sha256` (asset wins). Missing/nuisance JSON ⇒ embedded only.
2. `scan(targetDir)`:
   - For each table entry: `findCaseInsensitive` → stream-hash. `OSError`/read error ⇒ `locked`.
     Equal ⇒ `verified[rel]=absPath`. Unequal ⇒ `mismatched`.
   - `core_hits = CORE_VC8_FILES ∩ verified`. `ee_hint` = any of
     `NWN2_EE.exe | nwn2main_x64.exe | NWN2EnhancedEdition.exe` present.
   - `core_hits ≥ 1` ⇒ `{ok:true, message:"Verified GoG 1.23 install (N game files matched, X/8 core binaries ready)."}`.
   - `locked.length>0 && mismatched.length===0` ⇒ `{ok:false, message:"…Close Neverwinter Nights 2 (or pause antivirus/OneDrive)…"}` (not wrong-version).
   - `ee_hint || mismatched.length>0` ⇒ `{ok:false, is_wrong_version:true, message:"…do not match GoG Complete 1.23 (Aspyr Enhanced Edition or different patch)…"}`.
   - else `null` (keep scanning).
3. If `scan(folder)` is `null`, probe subfolders in order (user may pick a parent like `C:\GOG Games`):
   `game_data/bin`, `game_data/install`, `bin`, `Neverwinter Nights 2 Complete`,
   `Neverwinter Nights 2`, `NWN2 Complete`. Return first `ok`; else first wrong-version result;
   else `{ok:false, message:"Could not find nwn2main.exe in this folder. Pick the folder containing nwn2main.exe."}`.
4. Nonexistent folder ⇒ `{ok:false, message:"Folder does not exist."}`.

### 2.4 Candidate discovery: `candidateGameFolders(extraDirs?)` + `autoDetectGameFolder`

Ordered, de-duplicated (normalised absolute paths), existing dirs only
(`gog_detect.py:312-369`):

1. `extraDirs` (user-browsed / persisted config) that exist.
2. `<cwd>/game_data/bin`, `<cwd>/game_data/install`.
3. **Registry (Windows only)** — §2.5.
4. **Standard install paths** — Windows: for each *fixed* drive root (`GetLogicalDrives` +
   `DRIVE_FIXED==3`, fallback `C:…H:`), bases
   `{drive}\`, `{drive}\GOG Games`, `{drive}\GOG`,
   `{drive}\Program Files (x86)\GOG Galaxy\Games`, `{drive}\Program Files (x86)\GOG Games`,
   `{drive}\Program Files\GOG Galaxy\Games`, `{drive}\Games`
   × names `Neverwinter Nights 2 Complete | Neverwinter Nights 2 | NWN2 Complete | NWN2`.
   Linux/macOS: `~/GOG Games/Neverwinter Nights 2 Complete`,
   `~/Games/neverwinter-nights-2-complete`,
   `~/.wine/drive_c/GOG Games/Neverwinter Nights 2 Complete`.

`autoDetectGameFolder` returns the first candidate whose `verifyGameFolder().ok` is true, else
`null`. **Performance guard:** hashing is the expensive step — probe cheap existence
(`nwn2main.exe` present?) before hashing non-core files; cap total hashed bytes per scan at the
core 8 + display binaries first, extras only if a core file matched. (Python hashes everything;
TS may optimise ordering but must not change the `ok` predicate.)

### 2.5 Windows registry via `reg query` (Node has no `winreg`)

Node/Bun cannot read the registry natively. Shell out to the inbox `reg.exe` with `execFile`
(no shell interpolation), parse stdout. Two roots, mirroring `gog_detect.py:208-288`:

```ts
const regRoots = [
  ["HKLM", "SOFTWARE\\WOW6432Node\\GOG.com\\Games"],
  ["HKLM", "SOFTWARE\\GOG.com\\Games"],
  ["HKCU", "SOFTWARE\\GOG.com\\Games"],
] as const;
const uninstallRoots = [
  ["HKLM", "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall"],
  ["HKLM", "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"],
  ["HKCU", "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"],
] as const;
```

- **GOG.com\Games\<gameId>**: read values `gameName`, `path`, `workingDir`; keep `path` when
  `gameName` ∋ `neverwinter` or path ∋ `nwn2|neverwinter` (case-insensitive).
- **Uninstall\<key>**: keep when `DisplayName` ∋ `neverwinter nights 2`; take `InstallLocation`
  then `Inno Setup: App Path`, strip quotes.

```ts
export async function registryCandidates(): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const out: string[] = [];
  const query = async (hive: string, sub: string) =>
    capture("reg", ["query", `${hive}\\${sub}`, "/s"]); // /s = recursive; parse blocks
  // parse: lines "HKEY_...\<subkey>" then "    valueName    REG_SZ    data"
  ...
}
```

Parse defensively (value names contain spaces; split on `/\s+REG_SZ\s+/`). All failures ⇒ `[]`
(detection is best-effort; browse is the fallback). Unit-test the parser against canned `reg query`
output fixtures (§8) — never invoke real registry in CI. Timeout 10 s, kill on expiry (reuse the
`_run_subprocess` watcher pattern, §5.7).

### 2.6 User browse

The Web UI (§6) exposes a folder picker (`POST /api/v1/setup/browse-game` → `verifyGameFolder`).
In the OpenCode fork the *server* (Node) owns the filesystem; the UI sends a path string only
after the user picks it via the OS dialog (Tauri/Electron dialog in the shell, or a text field +
`Verify` button in pure-web mode). Server re-verifies server-side — never trust a client-supplied
`ok:true`.

### 2.7 Staging: `stageVerifiedBinaries(verified, destBin)`

Port `gog_detect.py:372-405` with hardlinks preferred:

```ts
export async function stageVerifiedBinaries(
  verified: Record<string, string>, destBin: string,
): Promise<number> {
  await mkdir(destBin, { recursive: true });
  let staged = 0;
  for (const [rel, src] of Object.entries(verified)) {
    const dst = joinPath(destBin, ...rel.replaceAll("\\", "/").split("/"));
    await mkdir(dirname(dst), { recursive: true });
    // Idempotent skip: destination already byte-identical.
    try { if ((await sha256File(dst)) === (await sha256File(src))) { staged++; continue; } } catch { /* restage */ }
    const tmp = `${dst}.staging-${process.pid}-${randomUUID()}`;
    let done = false, lastErr: unknown;
    for (let attempt = 0; attempt < 5 && !done; attempt++) {
      try {
        try { await link(src, tmp); }                       // hardlink: zero-copy, same volume
        catch { await copyFile(src, tmp, constants.COPYFILE_FICLONE); } // reflink→copy fallback
        await rename(tmp, dst);                             // atomic (same dir)
        done = true;
      } catch (e) {
        lastErr = e; await rm(tmp, { force: true });
        await sleep(400 * (attempt + 1));                  // locked-file backoff (AV/game)
      }
    }
    if (!done) throw new Error(`Could not stage ${rel} (file may be locked by NWN2 or antivirus): ${String(lastErr)}`);
    staged++;
  }
  return staged;
}
```

Notes: hardlink first only when `src`/`dst` share a volume; cross-volume `EXDEV` falls back to
copy automatically. **Post-stage re-hash the destination** for the 8 core files and refuse to mark
setup green on mismatch (defence against a racing AV quarantine). Preserve timestamps
(`copyFile` + `utimes` from source stat) so `nwn2check --doctor` mtime heuristics stay stable.
Binaries stay **readable but never written** by the toolchain (VC8 `dumpbin /disasm` is read-only).

---

## 3. One-click setup (kit + VC++ 2005 SP1) with bundled embeddable Python

Setup is a single idempotent server-side job (`POST /api/v1/setup/run`, §6) that the UI drives with
progress events. Stages (mapped from `app.py:_bg_auto_setup` percentages):

| Stage | Progress | Action |
|---|---|---|
| `resolving-python` | 0–5 % | §3.1 |
| `downloading-kit` | 5–35 % | §3.2 (`ensureKit`) |
| `installing-toolchain` | 35–100 %−ε | `setup_toolchain.py --dest .tools` (§3.3) |
| `staging-binaries` | interleaved | §2.7 if a game folder is known |
| `doctor` | 100 % | `nwn2check.py --doctor --json`; green ⇒ `setup_done(ok:true)` |

Re-running setup is always safe: kit up-to-date ⇒ skip download; `cl.exe` present ⇒ skip toolchain
(Python checks `os.path.isfile(cl_path)` first, `app.py:1043-1047` — port that guard).

### 3.1 Bundled Python resolution: `resolvePythonCommand()`

The kit scripts (`nwn2check.py`, `nwn2lint.py`, `setup_toolchain.py`) are **Python**; the TS
backend itself needs an interpreter to run them. Resolution order (first hit wins):

```ts
export interface PythonCommand { argvPrefix: string[]; display: string; kind: "bundled"|"system"|"frozen-exec"; }
export function resolvePythonCommand(env: NodeJS.ProcessEnv = process.env): PythonCommand | null { ... }
```

1. **`AESIR_PYTHON` env override** (explicit path, e.g. a managed embeddable install) — used as
   `argvPrefix=[thatPath, "-I"]`. Must exist and be executable; verify with `--version` probe.
2. **Bundled embeddable Python** shipped beside the server binary:
   `<exeDir>/python/python.exe` (Windows embeddable zip layout: `python.exe`, `python312.dll`,
   `python312._pth`, `Lib/`), `<exeDir>/python/bin/python3` (Linux/macOS tarball layout).
   This is the *primary* production path — the app must work on a clean Windows box with no system
   Python, which is exactly why the Python app bundle embeds its interpreter
   (`worker.py:1170-1171` frozen `--aesir-exec` shim, `__main__.py`).
3. **System Python**: `python`/`python3` on `PATH` (dev Linux). Version-check `>= 3.10`
   (`web/agents.md:32`); on Windows prefer `py -3` launcher if present.
4. **Frozen-exec fallback** (only when running from a PyInstaller-style single binary that embeds
   the kit runner): `[serverExe, "--aesir-exec", scriptPath]` — port of `worker.py:1170-1171` /
   `__main__.py:36-66`. Include for parity if the fork ships a frozen helper; otherwise omit.

Return `null` ⇒ setup fails fast with an actionable message ("No Python ≥3.10 found…") — never
silently fall through to a bare `python3` that may be Python 2 or missing `usr` libs. All kit
invocations thereafter use `[..., "-I", scriptPath, ...args]` (isolated mode: ignores
`PYTHONPATH`/`usercustomize`, matches `python3 -I scripts/...` in `web/agents.md`), with
`PYTHONUTF8=1`, `PYTHONIOENCODING=utf-8` in env, cwd = workspace.

```ts
const py = resolvePythonCommand();               // e.g. {argvPrefix:["…/python/python.exe","-I"]}
const p = spawnChecked([...py.argvPrefix, join(ws,"scripts","nwn2check.py"), "--doctor","--json"],
                       { cwd: ws, timeoutMs: 120_000, onChunk: progressBridge });
```

### 3.2 Kit download: `ensureKit(workspace, opts)`

Port `coord_client.py:252-351` + `_safe_extract_tar_gz` (`219-241`) + `_validate_kit_url`
(`244-249`). Constants: `MAX_KIT_MEMBERS=5000`, `MAX_KIT_FILE_BYTES=200 MiB`,
`MAX_KIT_TOTAL_BYTES=500 MiB`, `MAX_COORD_RESPONSE_BYTES=4 MiB`.

Steps:

1. `GET /api/v1/kit/latest` (unauthenticated) → manifest `{kit_version, kit_sha256?, artifacts[{name,url,sha256}], standards_version, grace_until?, grace_active?, install_steps?}`.
2. **Up-to-date shortcut:** if `workspace/kit_manifest.json` parses and `kit_version` matches
   (and `kit_sha256` matches when present) *and* `scripts/nwn2check.py` + `scripts/nwn2lint.py`
   exist ⇒ report 100 %, return manifest. (Port `coord_client.py:268-276`.)
3. Pick artifact: first `artifacts[]` whose name starts `aesir-kit` and ends `.tar.gz`, else first
   `.tar.gz`. None ⇒ error. `wantSha = artifact.sha256 || manifest.kit_sha256` (required, lower-case);
   missing ⇒ refuse unverified download.
4. **URL allowlist:** artifact URL must be `http(s)` with scheme+host *identical* to the coordinator
   base (`https://nwn2.dnd35tools.top`) — `_validate_kit_url`. (Same-host is the Python rule; do
   not widen to a domain suffix.)
5. Download to `workspace/.downloads/<name>.part` streaming with a running SHA-256 and byte cap
   (`200 MiB`); honour `AbortSignal` (cancel ⇒ delete `.part`, rethrow). On completion
   `rename(.part, .tar.gz)` (atomic), then compare hash: mismatch ⇒ delete tarball, throw
   `Kit SHA-256 mismatch (expected …, got …)`.
6. **Safe extraction** (the security-critical part — implement in TS, no shell `tar`):

```ts
interface TarMember { name: string; size: number; typeflag: string; linkname?: string; }
// 1. list members first (two-pass); reject entire archive if ANY member:
//    - typeflag is symlink '2' / hardlink '1' / device/fifo / anything but '0' (file) or '5' (dir)
//    - size < 0 or > 200 MiB; cumulative size > 500 MiB; member count > 5000
//    - normalised target escapes destDir (resolve + prefix check with trailing sep)
// 2. extract with streaming gunzip+tar parser (node-tar or tar-stream), writing only validated
//    regular files/dirs; set mtime from header; never follow links (none exist by step 1).
// 3. atomic manifest write: kit_manifest.json.tmp → rename (port coord_client.py:346-349).
```

   Prefer `tar-stream` (pure JS, streaming, no native deps) over shelling out to system `tar`
   (Windows `tar.exe` behaviour differs; shell-out also risks flag injection). If `node-tar` is
   already in the fork's dependency tree, its `strict:true` + explicit member filter is acceptable
   — requirement is the *checks*, not the library.
7. Return manifest; caller (§3.3) proceeds to toolchain staging. Emit progress 5→35 % scaled
   across download bytes / total length when `Content-Length` is known.

Kit layout after extract (fixed contract): `scripts/{nwn2check,nwn2lint,match_check,unit_flags,setup_toolchain}.py`,
`config/standards.json`, `config/standards_exceptions.json`, `include/nwn2/**`,
`symbols/<binary_id>.json.gz`, `docs/decode_guide.md` (playbook source, §5.4).

### 3.3 Toolchain + doctor: `ensureToolchain(workspace, py, opts)`

Port `app.py:1042-1065` + `web/agents.md:22-34,62-72`:

```ts
const clExe = join(ws, ".tools/msvc8/vc80sp1/Program Files/Microsoft Visual Studio 8/VC/bin/cl.exe");
if (!existsSync(clExe)) {
  await runChecked([...py.argvPrefix, join(ws,"scripts/setup_toolchain.py"), "--dest", join(ws,".tools")],
                   { timeoutMs: 30*60_000, onProgress });   // downloads VC.iso + VS80sp1 + dxsdk, hash-pins cl.exe 14.00.50727.762 + c2.dll
}
const doctor = await runJson([...py.argvPrefix, join(ws,"scripts/nwn2check.py"),
  "--doctor", "--game-dir", join(ws,"game_data/bin"), "--json"], { timeoutMs: 120_000 });
// green iff doctor.ok === true && doctor.verified_toolchains.includes("vc8_sp1")
```

- `setup_toolchain.py` itself downloads + SHA-256-verifies `VC.iso`, `VS80sp1-KB926748-X86-INTL.exe`,
  `dxsdk_apr2006.exe` and extracts to `.tools/msvc8/vc80sp1/` + `.tools/dxsdk_apr2006/sdk/`, then
  `toolchain_pin.py check --toolchain vc8`. The TS layer only orchestrates + times out + streams
  progress; it must not re-implement ISO extraction.
- Wine note (Linux/macOS dev): `cl.exe` runs under Wine (`WINEARCH=win32`); the wrapper sets the
  same env the Python `_run_subprocess` sets (short paths on Windows via `GetShortPathNameW`
  port — implement `winShortPath()` with an `execFile("cmd",…)`/FFI-free fallback: if the path is
  already <200 chars and ASCII-encodable, return unchanged, which covers ~all cases; port
  `worker.py:781-800`).
- Staging (§2.7) runs between toolchain and doctor when `game_dir` is known (Python order,
  `app.py:1067-1072`).
- Failure at any stage ⇒ write scrubbed traceback to `<dataDir>/setup.log` (port
  `app.py:1076-1093`: redact both API keys), emit `setup_done{ok:false, stage, message}`.

### 3.4 Capability attestation: `runReportCaps(identity, gameDir)`

```ts
const caps = await runJson([...py.argvPrefix, join(ws,"scripts/nwn2check.py"),
  "--report-caps", "--agent-id", identity.agentId, "--game-dir", gameDir,
  "--kit-version", manifest.kit_version]);
// then stamp (port worker.py:1238-1239):
caps.harness = "aesir-opencode";                       // was "aesir-contributor-gui"
caps.model_family = identity.claimModel;               // `${providerId}:${normalizedModel}`
const hello = await client.startHere(caps);            // POST /api/v1/start_here
// gate: hello.session_caps.verified_toolchains ⊇ {vc8_sp1} && verified_binaries.length > 0
```

`start_here` may return `kit_manifest.update_required` and a 24 h `grace_notice`
(`web/agents.md:135`) — surface both in the UI; `update_required` ⇒ re-run §3.2 before claiming.

---

## 4. GitHub device-code pairing

Port `coord_client.py:92-96` + `app.py:1095-1155`. RFC 8628 flow against
`https://nwn2.dnd35tools.top`; no auth on start/poll; the resulting `ak_…` Bearer key is the *only*
credential the coordinator ever sees from this app (stored server-side, never sent to the UI in
clear text after pairing — §6.3).

### 4.1 State machine

```
idle ──POST /setup/pair/start──▶ awaiting-approval ──token ok──▶ paired (persist key)
                                      │
              slow_down ⇒ interval+=5 │ authorization_pending ⇒ keep polling (resp. interval)
                                      │ expired_token / access_denied ⇒ failed (terminal)
                                      └─ deadline (expires_in, default 900s) ⇒ expired (terminal)
any state ──POST /setup/pair/cancel──▶ idle (AbortController aborted)
```

### 4.2 Server implementation (`src/aesir/pairing.ts`)

```ts
export interface DeviceStart {
  device_code: string; user_code: string;            // e.g. "AESIR-7K2P"
  verification_uri: string;                            // "/approve"
  verification_uri_complete: string;                   // "https://…/approve?code=…"
  expires_in: number; interval: number;                // 900 / 5 typical
}

export class PairingManager {
  private current: { gen: number; controller: AbortController; deviceCode: string;
                     interval: number; deadline: number } | null = null;

  async start(): Promise<DeviceStart & { opened: boolean }> {
    const s = await this.client.startDevicePairing();          // POST /api/v1/device/code {}
    if (!s.user_code || !s.device_code) throw new Error("incomplete pairing code — click Connect again");
    const url = s.verification_uri_complete
      ?? `${this.client.baseUrl}/approve?code=${encodeURIComponent(s.user_code)}`;
    const opened = await openBrowser(url);                     // shell open / xdg-open; false ⇒ UI shows link+code
    this.current = { gen: ++this.gen, controller: new AbortController(),
                     deviceCode: s.device_code,
                     interval: Math.max(3, s.interval || 5),
                     deadline: Date.now() + (s.expires_in || 900) * 1000 };
    void this.pollLoop(this.current);                          // emits SSE pair_* events (§6)
    return { ...s, verification_uri_complete: url, opened };
  }

  private async pollLoop(ctx): Promise<void> {
    while (!ctx.controller.signal.aborted && Date.now() < ctx.deadline) {
      await sleep(ctx.interval * 1000, ctx.controller.signal);
      try {
        const tok = await this.client.pollDeviceToken(ctx.deviceCode, ctx.controller.signal);
        if (tok.access_token) {
          await this.persistKey(tok.access_token);             // §4.3
          const st = await this.client.withKey(tok.access_token).status().catch(() => null);
          this.emit({ kind: "pair_done", ok: true, gen: ctx.gen, status_data: st });
          return;
        }
      } catch (e) {
        if (e.code === "slow_down") ctx.interval = Math.min(30, ctx.interval + 5);
        else if (e.code === "authorization_pending" || e.code === "pending") { /* continue */ }
        else if (e.code === "expired_token" || e.code === "access_denied")
          return this.emit({ kind: "pair_done", ok: false, gen: ctx.gen, message: String(e) });
        else if (e.status == null || e.status >= 500) { /* transient: continue polling */ }
        else return this.emit({ kind: "pair_done", ok: false, gen: ctx.gen, message: String(e) });
      }
    }
    if (!ctx.controller.signal.aborted)
      this.emit({ kind: "pair_done", ok: false, gen: ctx.gen,
                  message: "Pairing code expired — click 'Connect with GitHub' for a fresh code." });
  }
  cancel(): void { this.current?.controller.abort(); this.current = null; }
}
```

Matches `app.py:1123-1153` including quarter-second cancel responsiveness (sleep is abort-aware)
and transient-5xx tolerance. `openBrowser` is best-effort: on headless/SSH it returns `false` and
the UI must display `user_code` + URL prominently (copy-paste path, `web/agents.md:89`).

### 4.3 Key persistence

- Store `aesir_api_key` in the app's server-side config file (`<dataDir>/config.json`, mode `0600`
  on POSIX; DPAPI/ACL on Windows — document the limitation) — port of Python `_save_config`.
  Also accept `AESIR_API_KEY` env (agent sessions, CI): env wins over file.
- **Never** echo the key in logs, SSE events (emit `key_hint: "ak_…last4"` max), error messages
  (run the Python `_scrub` port over every surfaced string: redact known secrets + `ak_[A-Za-z0-9_-]+`
  + provider-key regexes), or `nwn2check` argv (caps payload carries no key).
- Manual fallback remains: "Create API Key" at `https://nwn2.dnd35tools.top/account`
  (`web/agents.md:128`) — UI exposes a paste-key field → `POST /api/v1/setup/key` (validates with
  `POST /api/v1/status`, then persists identically).

### 4.4 `CoordClient` (TS port of `coord_client.py:29-216`)

Single fetch-based client, `baseUrl` default `https://nwn2.dnd35tools.top`, 4 MiB response cap
(HTML-login-page detection included), `CoordError{status, code, payload}`:

| Method | Endpoint | Auth | Notes |
|---|---|---|---|
| `fetchProgress()` | `GET /api/v1/progress` | – | landing-page stats |
| `fetchKitLatest()` | `GET /api/v1/kit/latest` | – | §3.2 |
| `startDevicePairing()` | `POST /api/v1/device/code` | – | §4 |
| `pollDeviceToken(code, signal?)` | `POST /api/v1/device/token` | – | §4 |
| `startHere(caps)` | `POST /api/v1/start_here` | ✓ | §3.4 |
| `status()` | `POST /api/v1/status` | ✓ | never rate-limited |
| `listBands(agentId)` | `POST /api/v1/list_bands` | ✓ | §5.2 |
| `listUnits({...})` | `POST /api/v1/list_units` | ✓ | never rate-limited; `state/format/band/toolchain_id/limit/offset` |
| `claim({...})` | `POST /api/v1/claim` | ✓ + `Idempotency-Key` | §1, §5.2 |
| `attempt({...})` | `POST /api/v1/attempt` | ✓ + idem | key = `sha256("attempt\|binary\|unit\|agentId\|vSha\|srcHash")` |
| `saveDraft({...})` | `POST /api/v1/save_draft` | ✓ + idem | key = `sha256("draft\|…\|srcHash\|pct")` |
| `submit({...})` | `POST /api/v1/submit` | ✓ + idem | key = `sha256("submit\|binary\|unit\|agentId\|srcHash")` |
| `giveup({...})` | `POST /api/v1/giveup` | ✓ + idem | key = `sha256("giveup\|…\|reason\|srcHash")`; reason ≤280 chars; never rate-limited |
| `flag({...})` | `POST /api/v1/flag` | ✓ | never rate-limited, zero strikes |

Band claims use a fresh `crypto.randomUUID()` idempotency key per attempt (retry-safe);
unit claims likewise (Python `worker.py:1532,1550`). Response cap, HTML detection, and
`slow_down` handling port 1:1 from `_request` (`coord_client.py:35-82`).

---

## 5. Hybrid SETI@home worker pool — `1 unit = 1 fresh OpenCode session`

### 5.1 Shape

```
┌────────────────────────────── Controller (server, deterministic) ──────────────────────────────┐
│  resolvePython → ensureKit → ensureToolchain → stage → doctor ──▶ caps ──▶ start_here          │
│  status ──▶ releaseStaleClaims(each claim's own agent_id)                                     │
│  PoolSupervisor: autoWorkerCount(tier) slots, Ptried-units, slot tracking, caps, cooldowns     │
│     └─ WorkerSlot × N  (each = one agent_id = one OpenCode session at a time)                   │
│          pick band ─▶ listUnits ─▶ claim(identity) ─▶ write pack ─▶ spawn session ─▶ await    │
│          outcome ◀─ session (edit/bash/read + MCP) ─ judge: MATCH⇒lint⇒submit | else giveup   │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

The Controller never asks the model to *decide* anything about claims, ids, or retries; the
session never calls `claim`/`giveup`/`submit` REST directly (it may call MCP `attempt`/`save_draft`/
`submit` — §5.5 — with the Controller as safety net). This separation is what makes model switching,
crash recovery, and zero-penalty release tractable.

### 5.2 Controller lifecycle (port of `ContributorWorker._run_loop` + `ContributorPool`)

**Pool sizing** — `autoWorkerCount(tierMaxClaims, cpuCount?, hardCap=12)` =
`max(1, min(cores, tierMaxClaims, 12))` (Python `worker.py:748-752`). Tier caps come from
`status().tier_limits.open_claims` (new 4 / regular 8 / trusted 12 / power 20 / swarm 150 —
`web/agents.md:154-160`); re-read after `start_here`/`status`. Stagger worker starts (250 ms apart,
Python `2013-2120`) to avoid thundering-herd on `start_here`.

**Shared state** (single-process, `pool.ts`): `{ stop: AbortController, fatalReported,
matches, bytes, assists, apiCalls, attempts, triedUnits:Set<"binary|unit"> (cap 5000, FIFO-evict),
exhaustedSlots:Set<"binary|band">, activeGroupBands:Map, activeBinaries:Map,
providerCooldownUntil }` guarded by one mutex (JS single-thread ⇒ atomic sections between awaits;
keep critical sections synchronous).

**Per-slot loop:**

1. **Caps gate (once per slot start):** `checkPromoCutoff` is **deleted** (§5.6). If
   `spec.hard_cutoff_utc` exists in a future provider table it is *display-only*; never abort a
   running pool on it. Run `runReportCaps` → `start_here` → require non-empty
   `verified_toolchains`+`verified_binaries` (Python `1469-1485`); emit account event.
2. Stale recovery (§1.3) — slot 1 includes siblings.
3. While not stopped and session caps unhit (`apiCalls < maxApiCallsSession` default 200,
   `matches < maxMatchesSession` default 50 — Python `994-995`; adjustable via §6 config):
   a. **Band pick** `pickOpenBand(acquire=true)`: `listBands(agentId)` → filter
      `unlocked && open_funcs>0 && !(binary,band) ∈ exhausted` → sort by
      `(activeInTwinGroup, activeInBinary, remnantPenalty[open<100], bandRank, binRank, -openCount)`
      with `PREFERRED_BANDS=[128-255, 256-511, 0-127, 512-649]` and
      `PREFERRED_BINARIES=[nwn2server, nwn2main_amdxp, nwn2main, NWN2RulesLib,
      ServerMonitorConsole, nwn2scriptcompiler, NWN2_MemoryMgr, NWN2_MemoryMgr_amdxp]`,
      twin groups `{main_trio: nwn2main|nwn2main_amdxp|nwn2server, memmgr_pair: NWN2_MemoryMgr*,
      tools_pair: ServerMonitorConsole|nwn2scriptcompiler}` (Python `250-269,1298-1344`).
   b. **Candidates** `listUnits(binary, sizeBand, toolchainId:"vc8_sp1", state:"open",
      format:"full", limit:80)` → drop `paused`, non-`vc8_sp1`, tried-this-session,
      `failed_attempts>=3` (Python `1346-1378`).
   c. **Claim:** try up to 3 candidates by unit (`claim{unit, agentId, model:identity.claimModel,
      idempotencyKey:UUID}`); `409` (≠`agent_busy`) ⇒ mark tried, next candidate. Else band-claim
      with `excludeUnits = allTriedForBinary(binary, limit 200)`. Error taxonomy (§5.7).
   d. If claimed unit already tried ⇒ immediate `giveup(reason:"already_tried_in_session")`, loop.
   e. **Materialise pack:** validate `pack.dir` under `<ws>/decomp/packs/` and every
      `pack.files` path under it (reject `../` escapes — Python `1619-1632`); write files UTF-8/LF;
      write `source_path` parent (`decomp/src/<binary>/<unit>.cpp`). Remember (binary, unit) as
      current claim for the `finally` safety net.
   f. **Spawn fresh OpenCode session** (§5.3) with prompt pack (§5.4); await its terminal outcome
      (`matched | gave_up | aborted | crashed | timed_out`) with attempt/time budgets (§5.5).
   g. **Judge:** if session reports `MATCH-BYTES` (local `nwn2check --listing --json` verdict —
      Controller re-runs it; never trust the session's word alone) ⇒ `nwn2lint` clean ⇒
      `submit{source, verdict, modelName:providerId:model, harnessName:"aesir-opencode"}` with
      retry backoff `[2,5,10,20,40]s` on 429/5xx only (Python `1869-1894`). Else ⇒
      `giveup{reason, closestSource?, closestMatchPct?}` per §5.5 handoff gates.
   h. **Cleanup (always, `finally`):** release slot tracking, delete `decomp/packs/<binary>/<unit>/`
      (Python `1971-1974` — pack is per-claim scratch space), clear current claim. On `matched`:
      `matches++/bytes+=size`, refresh `status()` account event.
4. **Stop:** `AbortController.abort()` — sessions receive abort, in-flight `nwn2check` subprocesses
   are killed (watcher pattern §5.7), and every live claim gets `giveup(reason:"user_paused")`
   with a 6 s request timeout (Python `_safe_giveup` `1402-1419`). Pool watcher joins slots
   (8 s budget) then emits `paused`.

### 5.3 Fresh OpenCode session contract

One session **per claimed unit**, created after the claim lands and destroyed after judging.
Never reuse a session across units (context bleed: wrong headers, wrong address, stale listing).

**Session construction** (via the fork's own session API / `opencode serve` SDK — implementer maps
these fields onto the fork's types):

```ts
interface AesirSessionSpec {
  title: string;                                // `aesir:<binary>:<unit>` — makes leaks greppable
  agent: string;                                // dedicated "aesir-solver" agent (tools locked below)
  model: { providerID: string; modelID: string };   // from §1 identity (normalized)
  system: string;                               // §5.4 assembled prompt
  prompt: string;                               // initial user message: target facts + verdict protocol
  cwd: string;                                  // workspace root (paths below are relative to it)
  permission: SessionPermission;                // allowlist ONLY (see below)
  mcpServers: ["aesir"];                        // https://nwn2.dnd35tools.top/mcp + Bearer; §5.5
}
```

**Tool allowlist (locked down — deny by default):**

| Tool | Scope | Why |
|---|---|---|
| `read` | `decomp/packs/<binary>/<unit>/**`, `include/nwn2/**`, `symbols/**`, `decomp/src/<binary>/<unit>.cpp`, workspace `docs/decode_guide.md` | headers/packs/symbols are the model's only ground truth |
| `edit` | `decomp/src/<binary>/<unit>.cpp` **only** (the `source_path` from the claim) | one file per unit; prevents stray edits to packs/toolchain |
| `bash` | allowlisted argv prefixes only (§5.5.1): `nwn2check.py`, `nwn2lint.py` (via resolved Python), plus read-only `ls`/`cat`/`grep` inside pack dir if the fork needs them | compiler feedback on demand — the core win over the Python text loop |
| MCP `aesir.*` | `attempt`, `save_draft`, `submit`, `region_board`, `explain_rule`, `standards` (§5.5.2) | coordinator-visible progress + co-credit drafts |
| everything else (`webfetch`, `task`, `write` outside src, `bash rm/curl/…`) | **deny** | no network exfiltration of BYOB data; no sub-agent drift |

Enforcement: fork permission rules per session (`permission: { edit: { "*":"deny", "<src>":"allow" },
bash: { "*":"deny", "<py> scripts/nwn2check.py*":"allow", … }, external_directory: deny except pack/include }`)
plus a Controller-side pre-flight: reject session creation if the resolved permission set is broader
than the allowlist (fail closed, log `tech` event). Bash commands run through the §5.7 runner
(timeout 300 s, kill-tree on abort) — never a raw shell string built from model output.

**Budgets (per unit, defaults aligned to Python `maxAttemptsPerUnit=10`):**
`maxAttemptsPerUnit` counts *checker invocations the session makes* (Controller observes bash
calls); nudge the session via its next prompt turn at 7 ("7 attempts used; consider `save_draft`
near-miss then finish"), hard-abort at 10 with `giveup(reason:"max_attempts_reached")`.
Wall-clock ceiling: `min(leaseUntil − 120 s, claimTime + 90 min)` — abort at ceiling with
`giveup(reason:"session_timeout")`. Session crash (process exit, SDK error) ⇒ same giveup path
with `reason:"session_crashed"` + scrubbed error attached to the `tech` event (never to giveup —
coordinator `reason` ≤280 chars, keep it clean tokens).

### 5.4 Prompt assembly (port of `_RULES_TEXT` + `_FALLBACK_PLAYBOOK` + `_build_initial_prompt`)

System prompt = `buildSystemPrompt(workspace)` (Python `21-245`):

1. Header: *"You are a C++ decompilation engineer matching NWN2 Complete (GoG 1.23) x86 machine
   code byte-for-byte."*
2. **Rules** (`_RULES_TEXT` verbatim, trimmed for the session context — it is already concise):
   VC++ 2005 SP1 `/O2 /MD /EHsc /Gy`; first line `#include "../packs/<binary>/0xADDR/types.h"`;
   function named `FUN_<8hex>` (`extern "C"` free fn or `thiscall` member); declare — never define —
   other `FUN_`/`DAT_`; dllimport by `__imp_` name; no `__asm`/`<windows.h>`/`<stdint.h>`;
   Q1–Q15 lint (no Ghidra leftovers `param_N/uVar*/local_*/CONCAT*/in_EAX`, no sequential
   `v1/r1/n1/argN`, no AI/path mentions in comments; `Q3_GEIGER1` is REFUSE, never debt).
3. **Output protocol** (adapted for tools — replaces Python's "one ```cpp block" format):
   *Write the file with `edit`, then verify with the allowlisted `bash` checker; iterate on the
   first differing byte. When `nwn2check` says `MATCH-BYTES` and `nwn2lint` is clean, call MCP
   `submit` (or finish with verdict `submitted`).*
4. **Playbook:** `## How this compiler spells things` extracted from
   `workspace/docs/decode_guide.md` if ≥200 chars (port `_load_playbook` `215-232`), else the
   embedded `_FALLBACK_PLAYBOOK` (comparison-order, load-order, bool-return, ternary, loop,
   signedness, pack-pragma, float leads — keep verbatim; it encodes measured VC8 spellings).
5. **Worked examples:** the 6 examples from `_WORKED_EXAMPLES` (toggle-debug, CExoString ctor,
   resref memcmp, oid-index search, array DelIndex, calendar split) — keep; they teach header
   shape better than prose.

Initial user message = `_buildInitialPrompt(packet, localDisasm?)` (Python `899-960`):
`Target: FUN_<addr> (<size> B) | Symbol: …`, binary/compiler line, include line, convention/RTTI
if known, then **full pack files in priority order** (`pack.h`, `types.h`, `target.cpp`, then the
rest; skip `pack.json` — its facts are already in the header; skip `disasm.txt` when local
disasm is present), local `dumpbin /disasm` annotation when available (port `annotate_disasm`
`755-778`: append `; FUN_…/DAT_…` symbol tags), `starting_draft` source if present and total
≤ 100 000 chars, footer instruction. Pack-dir files are *also* on disk (§5.2e) so `read` can
re-fetch any file without re-sending it — the prompt is a convenience, not the only copy.

**Feedback turns** (Controller → session, when the session asks or after each `bash` check):
reuse `_buildFeedback` (`547-613`) shape — `Result: MISMATCH (match: X%, diff_bytes: N,
near_miss: …, first differing byte at +0x…)`, aligned `original | yours` listing window
±10/+80 rows with `!` marks (port `_mark_listing` `351-398`), `COMPILE-ERROR` scrubbed to ≤6
diagnostic lines / 200 chars (port `scrub_compiler` `401-432`), regression/plateau/duplicate
notes. In tool mode the session mostly generates its own feedback by running the checker; the
Controller injects this format only on nudges (attempt 7, plateau detection: same
`(diff_bytes, first_diff)` for 3 consecutive checks ⇒ inject "try a different spelling" turn once;
second plateau ⇒ abort+giving up `plateau_after_restart`, Python `1933-1954`).

### 5.5 Session-visible tools in detail

#### 5.5.1 `bash` (the compiler-feedback loop)

Allowlisted commands (argv built by the fork's bash tool from the model's command string, then
matched against prefixes; anything else denied):

```bash
"<python> -I scripts/nwn2check.py --binary <bin> --unit <unit> --src <source_path> --probe-flags --json"
"<python> -I scripts/nwn2check.py --binary <bin> --unit <unit> --src <source_path> --listing --json"
"<python> -I scripts/nwn2check.py --binary <bin> --unit <unit> --src <source_path> --region-score --json"   # ≥650 B units
"<python> -I scripts/nwn2lint.py --binary <bin> --unit <unit> --src <source_path> --json"
```

`<python>` is substituted with the resolved §3.1 prefix display form by the permission matcher
(compare on the script-path suffix, not the interpreter spelling, so bundled vs system Python both
match). `--probe-flags` matters: `/Od`//`/O1` discoveries ⇒ MCP `flag{wrong_opt_flag}` (zero
strikes, `web/agents.md:148`). Every checker run is counted toward `maxAttemptsPerUnit`; every
`MISMATCH` verdict is also reported to the coordinator via MCP `attempt` by the *session* if it
chooses, else by the Controller safety net (§5.2g) — dedupe by the deterministic idempotency key
so double-reporting is harmless.

#### 5.5.2 MCP (`https://nwn2.dnd35tools.top/mcp`)

Attach as remote HTTP MCP (Streamable HTTP, `2026-07-28` with `2025-11-25` fallback per
`web/agents.md:103`):

```json
{ "mcpServers": { "aesir": { "type": "http",
  "url": "https://nwn2.dnd35tools.top/mcp",
  "headers": { "Authorization": "Bearer <aesir_api_key>" } } } }
```

Session-facing tools (restrict the session's MCP tool list to these): `attempt` (progress),
`save_draft` (near-miss ≥70 % sharing, §5.5.3), `submit` (only on local `MATCH-BYTES`),
`region_board`/`save_draft` region mode for ≥650 B, `explain_rule` (Q-rule lookups),
`standards`. The Controller remains the submit authority: a session `submit` that succeeds is
verified by re-running the local check + lint before the Controller counts the match; a session
that finishes claiming `MATCH-BYTES` but whose file fails Controller re-check ⇒ treated as
mismatch (feedback turn if budget remains, else giveup). This belt-and-braces mirrors Python's
"never trust the prose" stance (`extract_cpp_code` + recompile, `worker.py:1708-1740`).

#### 5.5.3 Near-miss handoff gates (co-credit)

Share a draft when `bytePct ≥ 70 && bytePct − startingDraftPct ≥ 5` and ≥5 pts above the last
upload (≥1.5 pts above 90 %); on giveup, attach `closestSourceCode` only when
`bestPct ≥ 50 && bestPct − starting ≥ 5` (Python `1793-1835,1978-2002`). `bytePct` is computed
**only** from checker bytes: `MATCH-BYTES ⇒ 100`, else `100·(1 − diff_bytes/size)` (port
`byte_pct` `298-308`) — never asm-text similarity (deprecated helpers `616-745` are display-only
and must not gate anything).

### 5.6 Meta Ember: zero restrictions

- **No promo cutoff.** Delete `check_promo_cutoff` and the `hard_cutoff_utc` enforcement. The
  `meta_ember` provider entry keeps its signup/billing guidance as *documentation*, but the pool
  must never auto-stop, warn-block, or refuse calls because of a date
  (Python `providers.py:51-70,305-314`, `worker.py:1467,1512` — all removed in TS).
- **No special reasoning plumbing.** Python forces `reasoning_effort` for `meta_ember`/`opencode_go`
  (`worker.py:1669`, `providers.py:744,835`); in OpenCode sessions the fork's own model config
  governs — the Controller passes `{providerID, modelID}` and nothing else model-specific.
- Switching *to* Meta Ember (or away) is just a §1 identity change: new tag ⇒ new `agent_id` ⇒
  fresh `start_here` ⇒ no `agent_model` risk. This is the whole point of model-scoped ids.

### 5.7 Subprocess runner, error taxonomy, retries

**Runner** (port `_run_subprocess`/`_kill_process_tree` `803-896`): `spawn` (no shell), pipes
drained via `communicate`-style collection (large stdout >64 KB must not deadlock), watcher polls
abort every 150 ms and kill-trees (`taskkill /T /F` on Windows, `SIGTERM→SIGKILL` elsewhere),
timeout ⇒ `{code:-2}`, spawn failure ⇒ `{-3}`, cancel ⇒ `{-1}`. JSON stdout parsed tolerantly
(first `{…}` span — port `_parse_json_output`).

**Claim-loop error taxonomy** (port `worker.py:1552-1585`):

| Condition | Action |
|---|---|
| Provider/session fatal (401/402/403/404 from *model* provider, crash loop) | pool-wide stop, single `error` event, giveup live claims (`user_paused`-style clean release) |
| Coordinator 429/503/5xx/network | polite backoff (15 × 1 s, abort-aware), retry same slot |
| `nothing_open` / 404 | mark `(binary,band)` exhausted, next band |
| 409 `agent_busy` / "already holds" | stale-recovery (§1.3); ≤3 consecutive recoveries then error-break |
| 409 other (race lost) | mark candidate tried, next candidate |
| 403 `account_paused` / limits | surface message, stop pool (giveup/status still work) |
| Local `INFRA-ERROR` from checker | giveup `local_checker_infra_error`, next unit |
| Local `TIMEOUT` | consume attempt, continue session |
| Checker `REFUSED*` (Q-rules) | giveup `checker_refused:<verdict>` immediately (never burn attempts) |

**Submit retries:** `[2,5,10,20,40] s` on 429/5xx/network only; other 4xx terminal (Python
`1871-1894`). **Provider cooldown:** honour `Retry-After` (≤120 s) pool-wide before the next
session's first model call (port `_wait/_set_provider_cooldown` `1438-1456`); session-level
429s during a unit consume the attempt budget, not a pool fatal (unless auth-class).

## 6. `/aesir/*` REST + SSE API contract (Web UI skin)

The UI is a thin skin: it renders state and forwards intents; **all** §1–§5 logic lives server-side.
Base path `/aesir` (fork-namespaced so it never collides with coordinator `/api/v1/*` or OpenCode
core routes). JSON everywhere; errors `{error: {code, message, stage?}}` with the Python
`CoordError` codes passed through.

### 6.1 Endpoints

| # | Route | Method | Body → Response | Notes |
|---|---|---|---|---|
| 1 | `/aesir/health` | GET | → `{ok, version, python: string\|null, kit_version}` | unauthenticated liveness |
| 2 | `/aesir/status` | GET | → `AesirStatus` (§6.2) | **the** snapshot the UI renders; never rate-limited |
| 3 | `/aesir/setup/run` | POST | `{game_dir?}` → `202 {job_id}` | §3 pipeline; progress via SSE `setup_progress` |
| 4 | `/aesir/setup/browse-game` | POST | `{folder}` → `VerifyResult` (§2.3) | server re-verifies; UI shows badge text verbatim |
| 5 | `/aesir/setup/auto-detect` | POST | `{}` → `{found: VerifyResult\|null, candidates: string[]}` | §2.4 |
| 6 | `/aesir/setup/pair/start` | POST | `{}` → `DeviceStart & {opened}` (§4.2) | starts poll loop; SSE `pair_code`/`pair_done` |
| 7 | `/aesir/setup/pair/cancel` | POST | `{}` → `{ok:true}` | aborts poller |
| 8 | `/aesir/setup/key` | POST | `{api_key}` → `AesirStatus` | manual-key fallback (§4.3); validates via coordinator `status` first |
| 9 | `/aesir/worker/start` | POST | `{provider_id, model_id, workers?, max_attempts_per_unit?, max_api_calls_session?, max_matches_session?}` → `202 {pool_size, agent_ids}` | derives §1 identities, `start_here`, stale recovery, spawns slots; rejects if setup incomplete (`409 setup_incomplete`) or pool running (`409 already_running`) |
| 10 | `/aesir/worker/stop` | POST | `{}` → `202 {}` | abort + giveup-all (§5.2 step 4); SSE `status:paused/pausing` |
| 11 | `/aesir/worker/claim-preview` | POST | `{}` → `{binary, size_band, candidates}` | dry-run of §5.2 a–c without claiming (UI "what's next") |
| 12 | `/aesir/events` | GET | SSE stream | §6.4; `Last-Event-ID` replay (ring buffer 500) |

Config persistence: `POST /aesir/config` (provider/model/workers/budgets/game_dir) merges into the
server config file (0600) and returns the new `AesirStatus`. Changing provider/model while the pool
runs ⇒ `409 pool_running` (stop first) — this is what keeps §1.2.4's "finish-or-giveup before
switch" invariant enforceable.

### 6.2 `AesirStatus` snapshot

```ts
interface AesirStatus {
  setup: { stage: "idle"|"running"|"done"|"failed"; pct: number; message: string;
           python: string | null; kit_version: string | null;
           toolchain_ok: boolean; doctor: DoctorReport | null;
           game: VerifyResult | null };
  pairing: { state: "idle"|"awaiting"|"paired"|"failed"; user_code?: string;
             verification_url?: string; key_hint?: string /* "ak_…x7f2" */ };
  account: { handle: string; tier: string; claims: CoordinatorClaim[];
             verified_7d: number; strikes_7d: number; paused_until: string | null } | null;
  pool: { running: boolean; phase: "pausing"|"running"|"paused";
          workers: WorkerSlot[]; matches: number; bytes: number; assists: number;
          api_calls: number; attempts: number;
          caps: { max_api_calls_session: number; max_matches_session: number } };
  identity: { provider_id: string; model_id: string; agent_ids: string[] } | null;
}
interface WorkerSlot { index: number; agent_id: string;
  state: "idle"|"picking"|"claimed"|"solving"|"submitting"|"releasing";
  current: { binary: string; unit: string; fn_name: string; size: number;
             attempt: number; best_pct: number } | null; session_id: string | null }
```

Server builds this from in-memory pool state + last coordinator `status()` (cached ≤30 s, refreshed
on match/giveup/start). Keys are never included (`key_hint` only).

### 6.3 Security rules for the skin API

- Bind loopback by default; if exposed remotely, require the fork's normal auth. Never accept a
  client-supplied `agent_id`, `folder` proof, or `verified_files` — §2/§3 always re-derive.
- `POST /aesir/setup/key` and pairing responses never echo the full `ak_…` key; logs/SSE scrub via
  the `_scrub` port (redact configured secrets + `ak_…` + provider-key patterns).
- SSE payloads pass through the same scrubber. `folder` paths in events are basenames only beyond
  the pack/src relative paths (no absolute user paths in logs — mirrors `scrub_compiler`).

### 6.4 SSE event taxonomy (`GET /aesir/events`)

Port of the Python `on_event` kinds (`worker.py:_emit`, `app.py` queue) with stable names:

```ts
type AesirEvent =
  | { kind: "setup_progress"; pct: number; message: string }
  | { kind: "setup_done"; ok: boolean; stage?: string; message: string }
  | { kind: "pair_code"; gen: number; code: string; url: string; opened: boolean }
  | { kind: "pair_done"; gen: number; ok: boolean; message?: string }
  | { kind: "status"; state: "running"|"pausing"|"paused"; message: string }
  | { kind: "info"|"tech"|"error"; message: string; worker?: number }
  | { kind: "progress"; message: string; worker?: number; attempt?: number; api_calls?: number; attempts?: number }
  | { kind: "match"; message: string; worker?: number; fn_name?: string; unit_size?: number; matches?: number; bytes_matched?: number }
  | { kind: "assist"; message: string; worker?: number; fn_name?: string; assists?: number; match_pct?: number }
  | { kind: "account"; message: string; status_data: unknown }
  | { kind: "snapshot"; status: AesirStatus };
```

Every event carries `{id, ts}` (SSE `id:`/`data:`). UI reconnect replays from the ring buffer then
receives a fresh `snapshot`. `account.status_data` is the raw coordinator status (claims list
included) — the skin renders tier/limits/pause from it directly.

### 6.5 UI flow (normative ordering)

1. On load: `GET /aesir/status` → render setup badges (Python remains the mental model:
   game badge green/red, kit badge, GitHub badge — `app.py` badge names).
2. First run: user clicks **Auto-detect game** (`/setup/auto-detect`) or browses (`/setup/browse-game`).
3. **One-Click Setup** (`/setup/run`) → progress bar from `setup_progress` → green badges.
4. **Connect with GitHub** (`/setup/pair/start`) → show `user_code` + link (even if `opened:true`,
   show them — headless safety) → `pair_done{ok}` flips account badge green.
5. Pick provider/model (config) → **Start Helping** (`/worker/start`) → live worker cards from
   `snapshot`/`progress`/`match` events. **Stop Helping** (`/worker/stop`) → `pausing…paused`.

---

## 7. File/module layout (implementer's map)

```
src/aesir/
  agent-id.ts        §1  deriveAgentId, sanitizeHostname, modelTag, normalizeModelName, releaseStaleClaims
  gog-detect.ts      §2  sha256File, findCaseInsensitive, verifyGameFolder, candidateGameFolders,
                         registryCandidates, autoDetectGameFolder, stageVerifiedBinaries
  known-binaries.ts  §2.1 embedded table + asset loader (override semantics)
  kit.ts             §3.2 ensureKit, safeExtractTarGz, validateKitUrl
  python-runtime.ts  §3.1 resolvePythonCommand, runChecked/runJson (spawn wrapper, §5.7)
  toolchain.ts       §3.3 ensureToolchain, runReportCaps, winShortPath
  pairing.ts         §4   PairingManager, openBrowser, key persistence hooks
  coord-client.ts    §4.4 CoordClient, CoordError, idempotency-key builders, scrub()
  prompts.ts         §5.4 buildSystemPrompt, buildInitialPrompt, buildFeedback, markListing, scrubCompiler
  controller.ts      §5.2 WorkerSlot loop, pickOpenBand, candidateUnits, claim/giveup judging
  pool.ts            §5.2 PoolSupervisor, autoWorkerCount, shared state, caps/cooldowns
  sessions.ts        §5.3 spawnAesirSession (fork SDK adapter), permission allowlist builder
  routes.ts          §6  /aesir/* REST + SSE, AesirStatus assembler
aesir-assets/
  known_binaries.json   verbatim copy of tools/aesir_coord/known_binaries.json
test/aesir/
  agent-id.test.ts   §8.1   gog-detect.test.ts  §8.2   kit.test.ts  §8.3
  pairing.test.ts    §8.4   pool.test.ts        §8.5   prompts.test.ts §8.6
```

Dependencies: Node ≥20 (or Bun ≥1.1) stdlib only for §1–§4 except a streaming tar reader
(`tar-stream` recommended); no native modules. All fs access via `node:fs/promises`; all hashing
via `node:crypto`.

---

## 8. Verification & test plan (acceptance criteria)

### 8.1 `agent-id`

- Regex/length corpus: hostnames `""`, `"a"`, `"DESKTOP-AB12"`, `"my pc.local"`, 32/64-char junk,
  unicode; workers 1/9/12/99/100 ⇒ every result matches `AGENT_ID_RE` and `length ≤ 32`, starts
  alnum, ends `-w<n>`.
- Determinism: same inputs ⇒ same id; model switch (`muse-ember-1.1` → `claude-sonnet-4-5`) ⇒
  different tag, same host; provider switch with same model string ⇒ different tag.
- Stale recovery: fake `status.claims` with ids `{base}-w1`, `{base}-w2`, foreign id ⇒ only own/
  sibling ids released, each `giveup` carries *that claim's* `agent_id` (assert call args).
- Golden vectors: pin 3 full ids (compute once, hard-code) to catch accidental algorithm drift.

### 8.2 `gog-detect`

- Fixture tree with dummy files whose SHA-256s are injected via a temp `known_binaries.json`
  (never real game files in CI): exact match ⇒ `ok`, `core_count` correct; one-byte corruption ⇒
  `mismatched_files` + wrong-version message; EE-marker file ⇒ `is_wrong_version:true`;
  unreadable file (chmod 000) ⇒ locked message; parent-folder selection ⇒ subfolder probe hits;
  case-insensitive `miles/MSSDSP.FLT` resolution; quote-wrapped path input.
- `stageVerifiedBinaries`: hardlink preferred (same inode), cross-device fallback (mock `link`
  EXDEV), idempotent skip on identical dest, locked-dest retry ×5 then error, `.staging-` temp
  cleanup on failure.
- Registry parser: canned `reg query /s` transcripts (GOG + Uninstall roots, missing values,
  `REG_SZ` with spaces in paths) ⇒ expected candidate list; non-Windows ⇒ `[]`.

### 8.3 `kit` + `toolchain`

- Tar fixtures: valid kit ⇒ extracts; symlink member, hardlink member, `../escape` member,
  `>200 MiB` member header, >5000 members ⇒ each rejected, dest untouched; SHA mismatch ⇒ tarball
  deleted, `.part` cleaned on abort; foreign-host artifact URL ⇒ refused before download;
  up-to-date manifest ⇒ no network call (mock client counter).
- `resolvePythonCommand`: env override > bundled `python/python.exe` > bundled `python/bin/python3`
  > PATH; `<3.10` probe ⇒ skipped; none ⇒ `null` ⇒ setup error message (fake `PATH` fixtures).

### 8.4 `pairing`

- Scripted fake coordinator: `authorization_pending` ×2 → token ⇒ persisted + `pair_done{ok}`;
  `slow_down` ⇒ interval +5 (assert poll timestamps); `expired_token`/`access_denied` ⇒ terminal
  failed; deadline expiry ⇒ expired message; cancel mid-sleep ⇒ no further polls; 500s tolerated;
  `verification_uri_complete` absent ⇒ URL built from `user_code`.

### 8.5 `pool` / `controller`

- `autoWorkerCount`: (cores,tier) grid ⇒ `max(1,min(cores,tier,12))`.
- Band pick: twin-group balancing, remnant penalty, exhausted-slot exclusion (fixture `listBands`).
- Claim flow with fake client: candidate 409 ⇒ next candidate; band-claim `excludeUnits` =
  tried list; `agent_busy` ⇒ stale recovery ×≤3; `nothing_open` ⇒ slot exhausted.
- Giveup safety net: session crash/timeout/abort ⇒ exactly one `giveup` with the claim's own
  `agent_id` and a token reason; Stop during `nwn2check` ⇒ subprocess killed, claim released
  within the 6 s budget.
- **Model-switch regression (the §1 headline test):** claim under model A id ⇒ release ⇒ claim
  under model B id succeeds against a fake coordinator implementing `agent_model` binding;
  same-id model-B claim ⇒ 409 (proves the fake is faithful).
- Meta Ember: set a past `hard_cutoff_utc` in a fixture provider ⇒ pool still starts (asserts
  §5.6 deletion).

### 8.6 `prompts` / sessions

- Playbook extraction: guide with marker section ⇒ extracted; <200 chars ⇒ fallback text;
  `buildInitialPrompt` includes `pack.json`-facts but not the file body; `starting_draft` >100 k
  ⇒ omitted; unsafe `pack.dir` (`../../etc`) ⇒ rejected before write.
- Permission builder: produced ruleset denies `edit` outside `source_path`, denies non-allowlisted
  bash, includes the 4 checker prefixes + MCP allowlist; session spec carries
  `{providerID, modelID}` only (no reasoning-effort override for `meta_ember`).

### 8.7 End-to-end smoke (manual, real coordinator, throwaway account)

Clean VM: **Setup** (auto-detect a real GoG 1.23 install) → pair → start 1 worker → `MATCH-BYTES`
submit or clean `giveup` with zero penalty → stop mid-unit → verify claim released via
`/account` → switch model (e.g. Ember → OpenRouter free) → start again → first claim succeeds
(**no `agent_model` 409 anywhere in the log**). This is the release gate for the fork's Aesir mode.

---

## 9. Risks & open questions

1. **Server regex/message drift (§1.4).** Client enforces ≤32; server allows 64. If the server
   tightens to its documented 32, this spec is already compliant. Recommend upstream fix the
   `api.py:1377` message to "1-64 characters".
2. **`start_here` per-agent attestation vs pool size.** Each worker slot runs its own
   `--report-caps`+`start_here` under its own id (Python does this per worker). Cost is trivial;
   benefit: a slot whose doctor goes stale fails alone instead of poisoning siblings.
3. **Session SDK surface.** §5.3 names fields (`agent`, `model{providerID,modelID}`, `permission`,
   `mcpServers`) that must be mapped onto the fork's session-creation API; the *allowlist
   semantics* are normative even if field names differ. Verify deny-by-default behaviour with a
   probe session before wiring the pool (a permissive default would silently break §5.3).
4. **Bash permission matching on Windows.** Model-typed commands use forward/backslash variance;
   match on normalised script-path suffix (§5.5.1) and test with both bundled-Python spellings.
5. **Wine performance.** `cl.exe` under Wine is 3–10× slower; the 300 s checker timeout and
   kill-tree watcher (§5.7) are sized for it. Consider `--listing` only every other attempt on
   large units to cut feedback size (listing windows already cap at ~80 rows).
6. **Pack scratch cleanup.** §5.2 deletes `decomp/packs/<binary>/<unit>/` after judging. If two
   slots ever claim the same unit (cowork), cleanup must be refcounted — guard with the
   `activeGroupBands` accounting or a per-pack owner set; safest: include the slot index in the
   scratch dir name when `pack.dir` allows, else skip deletion while another slot holds the unit.
7. **Key storage on Windows.** `0600` has no POSIX meaning; document ACLs or shell out to DPAPI.
   Never store the key in the workspace (kit/toolchain trees get wiped by re-setup).




