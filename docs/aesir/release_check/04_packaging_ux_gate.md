# Release Auditor R4 — Windows Packaging, First-Run UX & Web Release Gate

**Scope:** `/home/redking/aesir-opencode` at tag `aesir-v0.1.0` (verified:
`git rev-parse aesir-v0.1.0 HEAD` → both `cad1a5ebf719be66547e4852377985c1db339879`,
working tree clean of source edits) **and**
`/home/redking/Neverwinter-Nights-2-Reverse-Engineering/web/easy.html`.

**Method:** read the workflow, packer, launcher, and UI in full; downloaded the
published release zip and inspected its actual contents (entry list, `_pth`,
`BUILD_ID.txt`, PE headers, icon resource, Authenticode presence); ran
`node --check` on both UI scripts (repo **and** shipped copies); verified the
release SHA-256 against the `.sha256` asset; traced the server's Python,
toolchain, folder-picker, and shell paths for spaced-install-path safety.

---

## 1. Published `aesir-v0.1.0` Windows Release Artifact

### 1.1 What was actually shipped (verified against GitHub)

`gh release view aesir-v0.1.0 -R kylechoidev/aesir-opencode --json tagName,assets,body`:

| Asset | Size | Download count |
|---|---|---|
| `AesirContributor-win64.zip` | **148,542,036 bytes (141.7 MiB)** | 1 |
| `AesirContributor-win64.zip.sha256` | 93 bytes | 1 |

- Release body matches the workflow template and correctly discloses:
  "Unsigned build: Windows SmartScreen may warn on first run."
  (`.github/workflows/aesir-windows-release.yml:170-172`)
- Downloaded zip SHA-256:
  `2886b90d99490a54add59806ee6095927598e08aaa19247352055106b5c47c30`
  — **matches** the published `.sha256` asset exactly. The shipped file is
  bit-identical to what the workflow produced. ✓
- Download URL is
  `https://github.com/kylechoidev/aesir-opencode/releases/download/aesir-v0.1.0/AesirContributor-win64.zip`
  (see §3: easy.html still points at a different, stale URL).
- **Bundle size is ~11× the "13.3 MB" easy.html claims.** Unpacked total is
  ~302 MB, dominated by `opencode.exe` (278,138,880 bytes uncompressed,
  136.5 MB compressed). This is the correct, expected size for an
  OpenCode+Bun standalone + embedded Python bundle — the number on
  easy.html describes the *old* pre-OpenCode build (see §3).

Full shipped entry list (44 entries): `AesirContributor.exe` (1,470,464 B,
GUI subsystem 2 ✓), `opencode.exe` (278 MB, console subsystem 3 ✓),
`BUILD_ID.txt`, `aesir-ui/{app.js,graph.js,index.html,styles.css}`,
`aesir-assets/{AesirContributor.ico,known_binaries.json}`, and
`python/` (the full embeddable distribution: `python.exe`, `pythonw.exe`,
`python312.dll`, `python312.zip`, all `.pyd` extensions, `sqlite3.dll`,
`libssl-3.dll`, `libcrypto-3.dll`, `vcruntime140*.dll`, `python312._pth`).

### 1.2 `BUILD_ID.txt` — correct and traceable ✓

Shipped content (verified from the zip):

```
AesirContributor 0.1.0
git: cad1a5ebf719be66547e4852377985c1db339879
built: 2026-12-11T13:41:35.588Z
python: 3.12.10 embed-amd64 sha256=4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3
opencode: windows-x64 single build
```

Version resolution (`script/aesir-pack-windows.ts:90-99`, workflow
`.github/workflows/aesir-windows-release.yml:86-98`) correctly derives
`0.1.0` from the `aesir-v0.1.0` tag via `AESIR_VERSION`/`OPENCODE_VERSION`,
and the git SHA pins the exact source commit. Support can identify any
user's build from this file. ✓

### 1.3 Embedded Python 3.12.10 stdlib completeness

- Pinned URL + SHA-256 (`script/aesir-pack-windows.ts:28-30`,
  workflow `:37-38`): `python-3.12.10-embed-amd64.zip`,
  SHA `4acbed6d…a3c3`. The packer re-verifies the cached download's hash
  before use and re-downloads on mismatch (`:110-140`). ✓
- Shipped `python/python312._pth` (verified from zip):
  ```
  python312.zip
  .
  ..\aesir-assets

  # Uncomment to run site.main() automatically
  #import site
  ```
  i.e. `import site` stayed **commented out** — meaning the primary smoke
  passed without it (the auto-retry path in `aesir-pack-windows.ts:436-445`
  was not needed). `..\\tools` is absent because no `--tools-dir` was
  passed (see §1.6 — deliberate design, not a defect). ✓
- **Stdlib audit of shipped `python312.zip`** (599 `.pyc` entries — the
  embeddable zip ships bytecode only, as expected): present —
  `sqlite3/__init__`, `ssl`, `urllib/request`, `ctypes`, `zipfile`,
  `tarfile`, `hashlib`, `json`, `subprocess`, `argparse`, `shutil`,
  `threading`, `pathlib`, `bz2`, `lzma`, `concurrent/futures`, `socket`,
  `socketserver`, `platform`, `collections`, `idna` stack, encodings.
  `tempfile.pyc` present (module, not package — an earlier false alarm in
  my own check). `zlib` resolves via the builtin `zlib` module +
  `_zlib`-equivalent handling in the embed layout; the packer's extended
  smoke (`aesir-pack-windows.ts:178-179`) imports `zlib, bz2, lzma`
  explicitly and the build passed it on `windows-latest`. Extension
  `.pyd` files in `python/` include `_sqlite3.pyd`, `_ssl.pyd`,
  `_ctypes.pyd`, `_hashlib.pyd`, `_lzma.pyd`, `_bz2.pyd`,
  `_decimal.pyd`, `_elementtree.pyd`, `_asyncio`, `_socket`,
  `_multiprocessing`, `_overlapped`, `_queue`, `_uuid`, `_zoneinfo`,
  `_wmi`, `_msi`, `pyexpat`, `unicodedata`, `select`, `winsound`. ✓
- The packer's mandatory smokes (workflow `:129-137` →
  `aesir-pack-windows.ts:433-447`): `opencode.exe --version`, basic +
  extended Python import audits (incl. `sqlite3` version print), and a
  live `opencode.exe aesir --port 0` → `AESIR_READY` → `GET /aesir/health`
  → `POST /aesir/shutdown` round-trip with a 30 s first-run AV allowance.
  The release could not have published if any smoke had failed. ✓

**Verdict on (a): the shipped Python embed is complete and smoke-verified
for `nwn2check.py` / `nwn2lint.py` / `match_check.py` / `setup_toolchain.py`
stdlib needs** — with the important architectural caveat in §1.6: those
four scripts are *not in this zip at all*, by design. They arrive at
first-run via the One-Click Setup kit download (see §1.6), and the
embedded interpreter is what runs them (`kit_setup.ts:244-254` bundled
candidates, `:307-314` bundled-first resolution). The stdlib surface used
by the kit scripts (subprocess, zipfile/tarfile, urllib, hashlib, json,
argparse, shutil, tempfile, pathlib) is fully present.

### 1.4 Icon embedding ✓ (both layers)

- **Source icon** `aesir-assets/AesirContributor.ico`: valid ICO,
  7 PNG entries 16²–256², 67,666 bytes (verified by parsing the header
  offline). ✓
- **Exe RT_ICON resource:** `aesir-launcher/build.rs:12` embeds it via
  `winresource` (with CompanyName/FileDescription/ProductName/
  LegalCopyright version info, `:13-17`). Verified in the shipped
  `AesirContributor.exe`: `.rsrc` section present (69,120 bytes), PNG
  signature found inside the resource section, UTF-16 "Project Aesir"
  string present. Explorer/taskbar will show the Aesir icon. ✓
- **Window icon:** `aesir-launcher/src/webview.rs:19` embeds the same
  `.ico` at compile time (`include_bytes!`), decodes the largest PNG
  entry (`:61-93`), and `main.rs:519` passes it to the tao window.
  Unit test `embedded_icon_largest_entry_is_256_png` (`webview.rs:742-746`)
  guards this. ✓
- `aesir-assets/AesirContributor.ico` is also staged into the bundle
  (`aesir-pack-windows.ts:46,395`) for good measure. ✓

### 1.5 SmartScreen / signing

- Both shipped exes are **Authenticode-unsigned** (certificate table
  VA/size = 0/0 in both PE headers — verified). The release body discloses
  this and warns about SmartScreen
  (`.github/workflows/aesir-windows-release.yml:172`). ✓ disclosure.
- **But** the launcher is a GUI-subsystem exe (`windows_subsystem =
  "windows"`, `main.rs:1`) with no console: if SmartScreen blocks the zip
  or antivirus quarantines/blocklists an unsigned exe, the failure mode is
  a silent no-window exit with the only diagnostic in
  `%LOCALAPPDATA%\AesirContributor\launcher.log` (`main.rs:55-60`) — a
  non-programmer will never find that file. The native message-box paths
  (`main.rs:466-469, 580-587`) cover server-start failures but not
  "Windows prevented the exe from launching at all." This is inherent to
  shipping unsigned exes; the mitigation burden falls on easy.html's
  SmartScreen copy (§3) and a support note. **P1** (see findings).
- The packer does not set `Zone.Identifier`/MOTW issues into the zip
  (Compress-Archive on `windows-latest`, `aesir-pack-windows.ts:304-320`);
  entries use backslash separators (`aesir-ui\app.js` etc., 41/44 entries)
  — standard for `Compress-Archive`, extracts correctly with Explorer's
  built-in extractor. ✓

### 1.6 Tools staging — deliberate absence, correctly handled downstream

The zip contains **no** `tools/` directory and none of
`nwn2check.py` / `nwn2lint.py` / `match_check.py` / `setup_toolchain.py`
(verified: zero matching entries). This is by design, not an omission:

- `aesir-pack-windows.ts:406-408`: "tools: none staged (pass --tools-dir
  DIR; tool sources live outside this repo)". The workflow never passes
  `--tools-dir`, so v0.1.0 ships without them.
- At first run, **One-Click Setup downloads the kit** (which contains
  `scripts/nwn2check.py`, `nwn2lint.py`, `setup_toolchain.py`) from the
  coordinator into the workspace (`kit_setup.ts:1210-1215` `ensureKit`,
  `:1451-1526` `ensureToolchain`), then runs them with the **bundled**
  embedded Python (`kit_setup.ts:244-254`, preferring
  `<appDir>/python/python.exe`). The up-to-date shortcut verifies
  `scripts/nwn2check.py` + `nwn2lint.py` presence before skipping the
  download (`:1290-1292`). ✓
- Consequence for the gate: **first-run internet dependency is mandatory**
  for the kit (manifest + tarball + VC++ toolchain download). easy.html
  says "no Python, no command line" — accurate — but should not imply
  "works fully offline on first run" (it doesn't claim that; see §3/P2).

### 1.7 Spaced Windows install path (`C:\Users\John Doe\Desktop\Aesir Contributor`)

This is the highest-risk first-run scenario (Agent 6C's PowerShell `&`
finding). I traced every place a spaced path can reach a shell:

**(a) Launcher → server spawn: SAFE.** `server.rs:570-588` uses
`std::process::Command` with an argv vector and `CREATE_NO_WINDOW`;
`.current_dir()` is the exe's parent. If `AesirContributor.exe` sits in
`C:\Users\John Doe\Desktop\Aesir Contributor\`, `opencode.exe` is located
via `std::env::current_exe()` (`server.rs:358-362`) — no string
interpolation into any command line. The `&`/space problem cannot occur
here. ✓

**(b) Server-side Python / kit spawns: SAFE (argv vectors).** All kit
execution goes through `spawn(argv[0], argv.slice(1))` with
`windowsHide: true` (`kit_setup.ts:475-489`) — no shell. `cl.exe` path
(`kit_setup.ts:1406-1418`) contains spaces by construction
(`Program Files\Microsoft Visual Studio 8\...`) and is passed as an argv
element by the *kit's own* `nwn2check.py` (subprocess list form) — the
server never string-joins it. The PowerShell folder-picker fallback
(`routes.ts:2131-2167`) uses `spawn("powershell", ["-NoProfile","-STA",
"-Command", script])` with single-quote escaping of title/path
(`replace(/'/g, "''")`, `:2133-2134`) — a spaced path like
`C:\Users\John Doe\...` inside single quotes is safe in PowerShell; the
`&` metacharacter is inert inside a quoted string. ✓ (This fallback is
only reached in a plain browser; the shipped app uses the native
`rfd`/`IFileOpenDialog` picker, `webview.rs:354-368`.)

**(c) AI bash-tool checker invocations: CORRECTLY QUOTED, with one
residual risk.** The pool builds the checker command from
`resolvePythonCommand(...).display`, which quotes any argv element
containing whitespace (`kit_setup.ts:256-264` `quoteForDisplay`:
`"C:\Users\John Doe\Desktop\Aesir Contributor\python\python.exe" -I`).
Permission rules and prompts are built from that same display string
(`hybrid_pool.ts:869-874, 926-937`; `prompts.ts:22-27, 128, 235`), and
the OpenCode shell tool executes via PowerShell on Windows
(`packages/core/src/shell/select.ts:102-115, 173-180`:
`powershell -NoLogo -NoProfile -NonInteractive -Command <cmd>`).
A double-quoted spaced exe path is correct PowerShell. **Residual risk:**
the AI model itself generates the command string from the prompt's
display prefix; a model that drops or mangles the quotes (e.g. emitting
the bare `C:\Users\John Doe\...` path) would fail with a PowerShell
parse error — annoying but recoverable (model retries, and the
server-side `ensureToolchain` doctor at `kit_setup.ts:1501-1515` uses the
argv-vector path and is unaffected, so setup itself cannot be broken by
spaces). The permission allowlist is anchored to the *quoted* display
(`prompts.ts:273-276` comment documents the anchoring), so an unquoted
variant would be **denied** rather than executed — fail-closed. ✓ behavior,
with a P2 note that first-run testing on a real spaced path remains the
only way to fully retire this risk (no CI job exercises a spaced
`appDir`; the pack smokes run in the runner's default spaceless path).

**(d) Workspace location: SAFE by default.** The workspace defaults to
`<dataDir>/workspace` under `%LOCALAPPDATA%\AesirContributor`
(`routes.ts:629-641`), *never* `process.cwd()` — explicitly fixing the
"polluted `C:\AesirContributor`" live-rig failure. `%LOCALAPPDATA%`
itself can contain spaces (`C:\Users\John Doe\AppData\Local\...`) for a
user literally named "John Doe" — but every consumer above uses argv
vectors or quoted display strings, so this is handled. The one place a
workspace path is interpolated into a *prompt string* (not a shell) is
harmless. ✓

**Verdict on spaced paths: the shipped v0.1.0 code is spaced-path safe by
construction** (argv spawns + display quoting + fail-closed permission
anchoring). This is a genuine improvement over the pre-6C state. Residual
P2: add a spaced-path smoke to CI (copy bundle to
`C:\Users\John Doe\...`-style dir, run doctor) before v0.2.

### 1.8 Other packaging observations

- Workflow gates the Windows build behind `test-linux` (server Aesir tests
  + launcher `cargo test --locked`, workflow `:41-68`). ✓
- `crt-static` (workflow `:127`) avoids shipping a VC++ runtime beside
  the launcher. ✓
- Release job re-uploads with `--clobber` (workflow `:174`), so re-runs
  of the tag workflow refresh assets rather than duplicating them. ✓
- Minor: `opencode.exe` subsystem is console (3) — expected for the
  Bun-compiled CLI; the launcher spawns it with `CREATE_NO_WINDOW`, so no
  black window appears. ✓

---

## 2. Non-Programmer First-Run UX (`packages/aesir-ui/`)

`node --check` passes on `app.js` and `graph.js` — **both the repo copies
and the shipped zip copies** (shipped files are byte-identical to repo
HEAD modulo CRLF line endings from the Windows checkout; verified by
normalized diff: `app.js`, `graph.js`, `index.html`, `styles.css` all
equal ignoring CRLF). DOM-ID integrity: **92 IDs in `index.html`, 83
`$(...)` lookups in `app.js`, zero missing** — every JS-referenced ID
exists in the markup; the 9 unreferenced IDs are all `aria-labelledby`
heading targets (correct usage). ✓

### 2.1 The exact first-double-click flow, step by step

1. **Double-click `AesirContributor.exe`** → single-instance mutex
   (`main.rs:212-250`; a second launch focuses the existing window and
   shows an info box, `:464-470`) → per-run token → server spawn →
   WebView2 window (1120×780, min 900×640, dark) → `GET /aesir/health` →
   auth header injection + HttpOnly cookie → first navigation
   (`main.rs:629-673`). If WebView2 is missing, the user gets a native
   "Download it now?" prompt (`main.rs:557-565`) instead of a blank
   window. ✓ No console window (`CREATE_NO_WINDOW`, `server.rs:587`).
2. **GoG auto-detect & Browse (`pick-folder` IPC):**
   - On init, if no known-good folder, the UI quietly auto-detects
     (`app.js:2853-2857` → `POST /aesir/setup/auto-detect`, `:1318-1347`).
     Found → badge "Verified ✓ N files" + activity line. Not found →
     "Couldn't find it automatically — press Browse…" (`:1339`). ✓
   - **Browse** uses the native picker first: `window.ipc.postMessage(
     "pick-folder")` (`app.js:1371-1372`), launcher answers via
     `__aesirFolderPicked` with `serde_json`-encoded path
     (`webview.rs:333-348`) — quotes/backslashes/Unicode in a path can
     never break the reply script (unit-tested, `webview.rs:880-890`).
     A second picker while one is open is answered `null` rather than
     stacking dialogs (`main.rs:727-732`). Fallbacks: JSON IPC form
     (`app.js:1379-1389`) → server endpoint `/aesir/pick-folder`
     (`:1417-1421`, PowerShell dialog `routes.ts:2131-2167`) → manual
     paste path (`:1432`). All three levels work; the manual path is
     always available. ✓
   - Verify posts to `/aesir/setup/browse-game` with a `{folder}` body
     (`app.js:1286-1290`) and a `{path}` retry on 404 (`:1298-1302`);
     wrong-edition / locked-files / mismatch states get distinct badges
     (`:1263-1274`). ✓
3. **One-Click Setup (Kit + VC++ 2005 SP1):** "Set Up Automatically"
   (`index.html:89`) → `POST /aesir/setup/run` (fallback `/aesir/setup`,
   `app.js:1508`) → live percent via SSE `setup_progress` + 3 s status
   poll safety net (`:1482-1490`) → `setup_done` clears the busy state
   (`:2408-2426`). The server downloads the kit, extracts it safely
   (two-pass tar, zip-slip guarded, `kit_setup.ts:1382-1390`), runs
   `setup_toolchain.py` to fetch VC++ 2005 SP1, then `nwn2check.py
   --doctor` (`:1454-1526`). Kit scripts run under the bundled embed
   Python (§1.6). SHA-256 mismatch aborts rather than trusting the
   download (`:1376-1379`). ✓ Button re-enables on failure with an
   error message and retry (`app.js:1513-1519`). Minor rough edge: the
   sliding pct means a slow download can sit at "5%" for a long first
   run — but the message text updates and the poll keeps it honest.
4. **GitHub Device Pairing:** "Connect with GitHub" (`index.html:101`) →
   `POST /aesir/setup/pair/start` (`app.js:1587`) → code box shows
   `user_code` + approval link (`:1533-1541`); if the server couldn't
   open the browser itself, the page opens it via `window.open` on the
   click gesture (`:1602-1604`) — inside WebView2 this is handed to the
   system browser by the launcher's navigation gating
   (`webview.rs:498-515`), so the user never gets trapped in a bare
   WebView2 page. `pair_done` SSE flips the badge to "Connected ✓"
   (`app.js:2434-2448`). Manual `ak_…` key path exists in a collapsed
   details (`index.html:109-116`, `app.js:1625-1654`). ✓ No leftover
   confusion: the code is large mono text, the link is labelled
   "Open the GitHub approval page". ✓
5. **Pick Provider + Refresh Models + API Key + Test Connection:**
   - **No provider is pre-selected** for fresh users — placeholder
     "Choose an AI provider…" (`index.html:120`, `app.js:1817-1831`;
     server-side neutral default `providers.ts:57-58, 226-233`). This is
     the eeab64cc fix and it is correctly reflected in all three layers
     (server preset, UI fallback list `app.js:1661-1675`, render logic).
     Meta Ember 1.1 sits in its neutral position with `promotion: null`,
     `restrictions: []` (`app.js:1672`; server `providers.ts:36-51, 198,
     718`) — **no Dec 15 cutoff copy, no auto-stop copy anywhere in the
     UI** (verified: zero `December`/`Dec 15` matches in `app.js` and
     `index.html`). The only Meta-specific chrome is the contextual help
     box shown *after* the user picks Meta (`index.html:123-126`,
     `app.js:1790-1791`). ✓
   - **Refresh Models** (`index.html:132`) → `POST /aesir/providers/models`
     (`app.js:1954-1990`): Tier 2 live discovery; a typed-but-unsaved key
     is sent ephemerally (`:1964-1965`). Source labelling
     ("live" / "catalog" / "built-in") via `model-hint` (`:1727-1733,
     1769-1775`) is plain-English and accurate. ✓
   - **API Key**: write-only, cleared immediately after save
     (`app.js:2057-2058`), "Saved ✓" badge (`index.html:145`),
     `scrub()` redaction on every server string echoed to the page
     (`app.js:49-66, 334-338`). Save auto-tests the key and auto-refreshes
     models (`:2062-2066`). ✓
   - **Test Connection** (`app.js:1992-2040`): friendly error map
     (`auth_failed`, `billing_or_forbidden`, `model_not_found`,
     `rate_limited`, … `:1944-1951`); success clears any stale fatal
     banner (`:2022-2024`) and shows latency/model-count bits. ✓
6. **Helpers (1–12):** visible numeric input next to Start
   (`index.html:199-203`), hidden mirror in the caps drawer
   (`:166-169`), single source of truth `syncWorkerCountInputs()`
   (`app.js:778-792`), clamped 1–12 (`:764-768`), disabled while running
   (`:788-790`) with debounce-persisted preference (`:2782-2810`). The
   drawer copy explicitly tells users where the control lives
   (`index.html:179`) — the old "So 1 helper is the max?" trap is fixed. ✓
7. **Start Helping:** blocks with a clear message if no provider is
   chosen (focus moves to the select, `app.js:2268-2275`) instead of
   silently assuming a default. On click: optimistic instant-alive UI
   (cards, live pill, graph heartbeat, feed line) before the server
   confirms (`:2281-2284`, `beginSessionUI :811-850`). 409-setup error
   routes the user back to steps 1–2 (`:2321-2323`). ✓
8. **Live Helper Cards + Breathing Graph + Token Meter + Programmed
   Commentary + Live `[QUIP]` Bubble + Loud Fatal Banner:**
   - Helper cards render per-worker state/target/action/timer with a
     signature-dedupe guard (`app.js:665-734`); server contract is real
     (`pool.workers` snapshots, `mergeWorkerSlots :521-565`).
   - Graph: gold cumulative bytes + emerald functions + teal live-activity
     heartbeat wave that breathes every second while running even before
     the first match (`graph.js:336-386`), scanline endpoint, check
     pulses (`:249-267`), reassuring overlay while bytes=0 (`:409-432`),
     reduced-motion respected (`:108-111`), HiDPI + ResizeObserver
     (`:562-584`). The HTML legend matches the canvas legend
     (`index.html:257-261` vs `graph.js:388-406`). ✓
   - Token meter: session totals, in/out/reasoning breakdown, tok/s with
     12 s+ exponential decay (`app.js:913-921`), velocity bands and
     gauge (`:923-928, 987-1000`), phase note (`:930-945`).
   - Programmed commentary: match/assist flashes supersede velocity
     captions (`:948-969`) — "100% BYTE MATCH! …", "So close! Saved a
     near-miss assist…", compiling/warming-up captions. All plain
     English; the only jargon ("tokens", "VC++ 2005") is immediately
     contextualised. ✓
   - `[QUIP]` bubble: server extracts `[QUIP]` chat lines outside code
     blocks, caps at 140 chars (`hybrid_pool.ts:283-306`), strict rule
     keeping them out of `.cpp` files (`prompts.ts:177`); UI shows the
     bubble ~25 s with model attribution, dedupe, and feed mirror
     (`app.js:1028-1049, 1117-1121, 2565-2572`). Scrubbed before DOM
     (`normaliseQuip :879-892`). ✓
   - **Loud fatal banner**: pool-wide fatals (401 invalid key etc.) show
     the assertive `role="alert"` banner inside the Start card with
     auth-specific recovery hint (`index.html:214-222`,
     `app.js:407-447, 2586-2594`). Dismiss remembers the exact text so a
     repeating snapshot can't resurrect it (`:412, 430-434`); Start and
     successful Test Connection clear it (`:2260, 2024`). A stopped
     session can no longer be mistaken for "nothing happened". ✓
   - Activity feed caps at 8 visible lines with a full Technical Log
     underneath (`app.js:395-397`, `index.html:304-311`). ✓
9. **Stop Helping / Close Window:** Stop → `POST /aesir/worker/stop`,
   "Pausing…" pill, handlers hand work back cleanly (`app.js:2348-2366`);
   close → window hides immediately, shutdown thread awaits the 8 s
   `POST /aesir/shutdown` (claims `giveup` first) before stdin EOF /
   child-wait / kill / job-drop (`main.rs:301-329, 375-402`;
   `server.rs:32` budget; unit-tested `main.rs:810-817`). Server dying
   mid-session produces a native error box, not a frozen window
   (`main.rs:749-764`). ✓

### 2.2 Jargon / broken-fallback / rough-edge sweep

- **No Dec-15 / cutoff / auto-stop copy remains anywhere in the UI.**
  Verified by grep over `packages/aesir-ui/` and `packages/server/src/aesir/`:
  the only hits describe the *absence* of restrictions
  (`providers.ts:4, 36-51, 718`; `hybrid_pool.ts:12, 3191`;
  `app.js:7-11, 1660, 1817`; `README.md:44-49`). Server policy is
  explicitly "no local spend cap, by policy" (`providers.ts:198`). ✓
- **Fallbacks all degrade gracefully:** providers → built-in list
  (`app.js:1846-1849`), progress → `/api/v1/progress` then "will appear
  when the helper connects" (`:1171, 1231`), setup → 3 s poll if SSE
  drops (`:1482-1490`), picker → server → manual (`:1415-1434`), graph
  throws are caught everywhere (`:469-471, 844, 2314`…). `clock()`
  (`:68-78`) and a few defensive dead branches in `applyConfigView`
  (`:1873`) are slightly convoluted but harmless.
- **Minor copy rough edges (P2):**
  - `index.html:115` links the account page at
    `https://nwn2.dnd35tools.top/account` — correct host, but the
    footer hardcodes the Meta key page (`:319`) as the only "get a key"
    link while the product is now provider-neutral; fine as a footer
    shortcut, slightly off-message for the neutral positioning.
  - `app.js:629-635` helper-card copy names `nwn2check.py` in a
    user-facing action string ("Compiling with VC++ 2005
    (nwn2check.py)…") — mildly technical for a non-programmer, though
    immediately preceded by the plain-English clause. P2 cosmetic.
  - `index.html:31` hero says "press Set Up Automatically once" —
    accurate; the kit re-runs safely, so no harm.
  - The `meta-help` box text (`index.html:124`) is neutral and correct.
- **One UX gap worth noting (P2):** the fatal banner's generic hint
  (`index.html:219`) is replaced by the auth-specific hint only when the
  message matches the auth regex (`app.js:419`); a non-auth fatal shows
  "Check your API key and provider selection above…" — reasonable, since
  most fatals *are* auth. Not a defect.

**Verdict on §2: first-run UX is genuinely good.** The flow a brand-new
player experiences is walkable end-to-end with no dead ends, no stale
promo copy, no broken fallbacks found, and the live-feedback surfaces
(cards, breathing graph, token meter, commentary, quips, fatal banner)
all function as designed. Remaining items are cosmetic P2s.

---

## 3. `web/easy.html` Release Readiness — **NOT READY. Do not point anyone at it.**

`easy.html` describes the **old pre-OpenCode build** (the 13 MB
single-exe distribution). Every factual claim tied to the binary is
stale against `aesir-v0.1.0`. Exact required changes, with file:line
evidence in `/home/redking/Neverwinter-Nights-2-Reverse-Engineering/web/easy.html`:

### P0 — wrong binary, wrong size, wrong flow

1. **Download URL is wrong (404s or serves the old build).**
   `:139` links `/downloads/AesirContributor-win64.zip` — a site-local
   path that does not match the published asset. Must become the GitHub
   release URL:
   `https://github.com/kylechoidev/aesir-opencode/releases/download/aesir-v0.1.0/AesirContributor-win64.zip`
   (verified live via `gh release view`, §1.1). Until fixed, the
   "Download" button either 404s or delivers the obsolete 13 MB build
   whose entire server/UI stack no longer exists.
2. **Size is wrong by 11×.** `:143` "13.3 MB (Windows 64-bit)" → actual
   **148,542,036 bytes ≈ 142 MiB (149 MB decimal)**. Update text (suggest
   "~142 MB download; extracts to ~300 MB — opencode.exe + embedded
   Python"). The "one lightweight Windows app" lead copy at `:138`
   should also be softened accordingly.
3. **SHA-256 is the old build's hash.** `:144`
   `db507640…a5` → actual
   `2886b90d99490a54add59806ee6095927598e08aaa19247352055106b5c47c30`
   (verified by downloading the zip and hashing it; matches the
   published `.sha256` asset). Shipping the wrong hash actively breaks
   the one integrity check the page offers.
4. **The Meta Ember pre-selection + Dec 15 cutoff narrative is false
   for v0.1.0 and contradicts the shipped product:**
   - `:163` "through December 15 US time, Meta Ember 1.1 is the #1 best
     option…" → remove. v0.1.0 is provider-neutral: **no provider is
     pre-selected** (`providers.ts:57-58`, UI `app.js:1817-1831`).
   - `:171-172` "Get your free Meta Ember 1.1 API key / Free through
     December 15 US time · capped at $1 maximum" → must be rewritten as
     "pick any AI provider" with the old Meta card demoted/removed.
     There is **no cutoff and no auto-stop** in the shipped build
     (`providers.ts:36-51, 198, 718`; `hybrid_pool.ts:12`).
   - `:177-180` the 4-step dev.meta.ai / $20 hold / $1 cap walkthrough →
     delete or collapse into an optional "first time using Meta?"
     sub-note. In v0.1.0 the user picks a provider in-app; Meta is one
     neutral row (`app.js:1669-1672`).
   - `:182` "Built-in safety switch: …automatically stops calling Meta
     on December 15 at 11:50 PM…" → **delete outright.** This behaviour
     does not exist in v0.1.0; keeping it actively misleads users about
     a safeguard they don't have (and about restrictions that aren't
     there).
   - `:198` "Meta Ember 1.1 is already pre-selected!" → false in
     v0.1.0 (placeholder "Choose an AI provider…" is the default);
     following the page, a user will look for a pre-selection that
     isn't there and may conclude the app is broken.
   - `:218-219` FAQ 2 ($20 hold / $1 cap / "free until December 15") and
     `:232` FAQ 5 ("keep helping after Dec 15" framing) → rewrite to
     match the neutral provider model; the $1-cap rationale is now
     moot copy.
5. **The "4 clicks" flow (`:190-192`, `:195-198`) does not describe
   v0.1.0.** Actual first-run flow (§2.1): unzip → double-click →
   (auto-detect or Browse) → **Set Up Automatically** (Kit + VC++ 2005
   SP1 download, minutes on first run) → **Connect with GitHub**
   (device code) → **pick provider + model (Refresh) + paste key + Save
   + Test Connection** → set Helpers (1–12) → **Start Helping**. The
   page's step 3 compresses setup+pairing into one bullet and step 4
   omits provider/model/test entirely. Rewrite both parts ("Two short
   steps" → realistically three: game folder+setup, connect+key,
   start) and update the `~2 minutes`/`4 clicks` badges (`:174, :192`).

### P1 — should-fix before promotion

6. **First-run internet requirement is undisclosed.** v0.1.0 downloads
   the kit + VC++ toolchain on first setup (§1.6, §2.1 step 3). The page
   should say "one-time download on first setup (~minutes); embedded
   Python ships in the zip so there's nothing else to install." The
   current copy ("everything bundled inside", `:138`) is true for
   Python but implies the checker kit is bundled too — it is not
   (`aesir-pack-windows.ts:406-408`).
7. **SmartScreen copy is directionally right but thin for an unsigned
   142 MB zip** (`:149-150`). Add the specifics users will actually hit:
   "Windows protected your PC" → **More info → Run anyway**; the
   extracted folder must stay together (already at `:154` ✓ — keep);
   and what to do if antivirus quarantines `opencode.exe` (restore from
   quarantine / allowlist the extracted folder). The release body
   itself carries the same warning (workflow `:172`) — mirror it.
8. **Extract-location advice (`:154`)** says use `C:\AesirContributor`;
   v0.1.0 handles spaced paths (§1.7) and defaults its workspace to
   `%LOCALAPPDATA%\AesirContributor\workspace` (`routes.ts:636-641`),
   but the advice to extract to a normal folder and keep the folder
   together remains correct and should stay. Optionally note
   "a folder with spaces in the name (e.g. your own name) works fine."

### P2 — minor

9. `<title>`/meta (`:6-7`) and hero SETI copy (`:117-118`) remain
   accurate. The live-progress widget (`:122-131`, `:262-293`) targets
   `/api/v1/progress`, which the coordinator serves (`coord_client.ts:370-372`)
   — still valid; fallback text is graceful. ✓
10. Footer/nav links (`:97-100, 251-257`) unchanged and fine. The
    "21 NWN2 game files" claim (`:124`) is a coordinator-side stat, not
    affected by the packaging change.

**Bottom line for §3: easy.html must NOT be linked from release
announcements until items 1–5 are fixed.** The page currently sends
users to a wrong URL, under-quotes the download size by 11×, publishes
the wrong checksum, and teaches a pre-selection/cutoff model that the
shipped app deliberately removed in eeab64cc.

---

## Findings summary (severity-tagged)

### P0 Blocker

- **B1 — easy.html ships the old build's URL, size, hash, and flow.**
  `easy.html:139` (stale `/downloads/…` URL), `:143` "13.3 MB" (actual
  148,542,036 B), `:144` `db507640…` (actual
  `2886b90d…47c30`, verified), `:163, :171-182, :198, :218-219, :232`
  (Meta pre-selection + Dec 15 cutoff/auto-stop copy for a build that
  has neither — `providers.ts:36-51, 198, 718`; `app.js:1817-1831`),
  `:190-192, :195-198` ("4 clicks" flow omitting setup/pair/model/test).
  Fix easy.html per §3 items 1–5 before pointing anyone at it.

### P1 Should-fix

- **S1 — Unsigned-exe silent-failure mode has no in-page recovery.**
  Both exes unsigned (verified PE cert table 0/0); SmartScreen/AV
  blocking `AesirContributor.exe` (GUI subsystem, `main.rs:1`) yields a
  no-window exit whose only diagnostic is
  `%LOCALAPPDATA%\AesirContributor\launcher.log` (`main.rs:55-60`).
  easy.html's SmartScreen box (`:149-150`) is the only mitigation;
  strengthen per §3 item 7 and mention the log path in release notes.
- **S2 — First-run kit download undisclosed on easy.html.**
  `easy.html:138` "everything bundled inside" vs. shipped reality: kit
  scripts are downloaded at setup (`kit_setup.ts:1210-1215, 1454-1526`;
  packer `aesir-pack-windows.ts:406-408, 397-408`). Add one sentence
  (see §3 item 6). (The Python embed itself *is* bundled and complete —
  §1.3.)
- **S3 — No spaced-path CI smoke.** Code is spaced-path safe by
  construction (§1.7: argv spawns `server.rs:570-588`,
  `kit_setup.ts:475-489`; quoting `kit_setup.ts:256-264`; fail-closed
  allowlist `prompts.ts:273-276`), but no job extracts the bundle to a
  spaced path and runs the doctor. Add one before v0.2.

### P2 Minor

- **M1 — UI copy:** `app.js:629-635` exposes `nwn2check.py` in a
  user-facing action line; `index.html:319` footer privileges the Meta
  key page amid provider-neutral positioning. Cosmetic only.
- **M2 — `clock()` (`app.js:68-78`)** has a dead first computation
  (`const d` immediately shadowed by manual normalisation); harmless.
- **M3 — Release size expectations:** 142 MiB download / ~302 MB
  extracted (§1.1) will surprise users primed by the old 13.3 MB page;
  the GitHub release body (workflow `:170-172`) does not state the size.
  Add size + extract-space note to release notes.
- **M4 — Zip entry separators** are backslashes (Compress-Archive);
  some third-party extractors on non-Windows display them oddly.
  Windows Explorer handles them correctly; acceptable.

### Verified-good (no action)

- Published zip bit-identical to workflow output (SHA verified, §1.1);
  `BUILD_ID.txt` accurate (§1.2); Python 3.12.10 embed complete +
  smoke-verified incl. `sqlite3` (§1.3); icon present in both RT_ICON
  and window layers (§1.4); SmartScreen disclosed in release body
  (§1.5); spaced-path handling correct by construction (§1.7);
  `node --check` clean (repo + shipped); DOM IDs 100% consistent;
  provider-neutral default with zero cutoff copy; picker IPC
  JSON-encoded and injection-proof; fatal banner, quip bubble, token
  meter, breathing graph all correctly wired server↔UI.

---

## VERDICT: CONDITIONAL GO

**The `aesir-v0.1.0` Windows bundle itself is shippable** — the artifact
on GitHub is the correct, smoke-verified, fully-traced build: complete
embedded Python, correct `BUILD_ID.txt`, icons embedded at both layers,
spaced-path-safe spawning, and a first-run UX with no broken fallbacks
or stale promo copy. **Condition:** `web/easy.html` must be corrected
(download URL, size, SHA-256, provider-neutral flow, removal of all
Dec-15/pre-selection copy, first-run download + SmartScreen notes —
§3 items 1–8) **before** it is linked from any release announcement.
S1–S3 should land before the next public push; M1–M4 at leisure.

*Audit complete. No source files were modified; this report is the only
file written (`docs/aesir/release_check/04_packaging_ux_gate.md`). The
published zip was downloaded to `/tmp/opencode/r4/` for inspection.*
