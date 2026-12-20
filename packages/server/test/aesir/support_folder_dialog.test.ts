import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

async function flush(times = 40) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function track(promise: Promise<unknown>) {
  const state: { settled: boolean; value: unknown } = { settled: false, value: undefined };
  Promise.resolve(promise).then((value) => { state.settled = true; state.value = value; }, () => { state.settled = true; });
  return state;
}

type HarnessOptions = { ipcThrows?: boolean; initialPath?: string; plainBrowser?: boolean; serverThrows?: boolean; serverPayload?: Record<string, unknown>; verifyGate?: Promise<unknown> };

async function makeHarness(opts: HarnessOptions = {}) {
  const src = await readFile(join(import.meta.dir, "../../../aesir-ui/app.js"), "utf8");
  const start = src.indexOf("let pendingPick");
  const browseStart = src.indexOf("async function browseForGame");
  const kitStart = src.indexOf("kit setup", browseStart);
  const end = src.lastIndexOf("/*", kitStart);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(browseStart).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(browseStart);
  const slice = src.slice(start, end);
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const win: { ipc?: { postMessage: (msg: string) => void }; __aesirFolderPicked?: (...args: unknown[]) => void } = {};
  const harness = {
    ipc: [] as string[],
    ipcThrows: Boolean(opts.ipcThrows),
    apiCalls: 0,
    verifyCalls: [] as string[],
    msgs: [] as { text: string; kind: string }[],
    focusCount: 0,
    win,
    timers,
    fireTimers: () => { const cbs = [...timers.values()]; timers.clear(); for (const cb of cbs) cb(); },
  };
  const els = {
    gamePath: { value: opts.initialPath ?? "", focus: () => { harness.focusCount++; } },
    browseGame: { disabled: false },
    gameMsg: { textContent: "", className: "" },
  };
  if (!opts.plainBrowser) {
    harness.win.ipc = { postMessage: (msg: string) => { harness.ipc.push(String(msg)); if (harness.ipcThrows) throw new Error("fake ipc failure"); } };
  }
  const sandbox = {
    window: harness.win,
    els,
    setMsg: (el: { textContent: string } | undefined, text: unknown, kind: string = "") => { harness.msgs.push({ text: String(text ?? ""), kind: String(kind ?? "") }); if (el) el.textContent = String(text ?? ""); },
    logTech: () => {},
    api: async () => { harness.apiCalls++; if (opts.serverThrows) throw new Error("fake server picker failure"); return opts.serverPayload ?? {}; },
    unwrap: (payload: unknown) => payload ?? {},
    verifyGame: async (path: string) => { harness.verifyCalls.push(String(path)); if (opts.verifyGate) await opts.verifyGate; return { ok: true }; },
    setTimeout: (cb: () => void) => { const id = nextTimer++; timers.set(id, cb); return id; },
    clearTimeout: (id: unknown) => { timers.delete(Number(id)); },
    console,
  };
  const context = createContext(sandbox);
  const suffix = "\n;globalThis.__harness = { pickFolderNative, browseForGame };";
  runInContext(slice + suffix, context, { filename: "app.js" });
  const api = (sandbox as typeof sandbox & { __harness: { pickFolderNative(path: string): Promise<string | null>; browseForGame(): Promise<void> } }).__harness;
  function picked(...args: unknown[]) { if (!win.__aesirFolderPicked) throw new Error("picker callback missing"); win.__aesirFolderPicked(...args); }
  return { ...harness, get ipcThrows() { return harness.ipcThrows; }, set ipcThrows(value: boolean) { harness.ipcThrows = value; }, get apiCalls() { return harness.apiCalls; }, els, pick: api.pickFolderNative, browse: api.browseForGame, picked, getPendingPick: () => runInContext("pendingPick", context) as unknown };
}

test("overlapping native picks coalesce to one IPC and both resolve the callback path", async () => {
  const h = await makeHarness();
  const p1 = h.pick("C:/Fake/Before");
  const p2 = h.pick("C:/Fake/Before");
  expect(h.ipc).toEqual(["pick-folder"]);
  expect(h.timers.size).toBe(1);
  h.picked("pick-fake", "C:/Fake/NWN2");
  expect(await p1).toBe("C:/Fake/NWN2");
  expect(await p2).toBe("C:/Fake/NWN2");
  expect(h.getPendingPick()).toBeNull();
  expect(h.timers.size).toBe(0);
});

test("overlapping browse calls coalesce, verify once, and re-enable the button on success", async () => {
  const gate = deferred();
  const h = await makeHarness({ verifyGate: gate.promise });
  const first = h.browse();
  const second = h.browse();
  const tf = track(first);
  const ts = track(second);
  await flush();
  expect(h.ipc).toEqual(["pick-folder"]);
  expect(ts.settled).toBe(true);
  expect(tf.settled).toBe(false);
  expect(h.els.browseGame.disabled).toBe(true);
  h.picked("pick-fake", "C:/Fake/NWN2");
  await flush();
  expect(h.verifyCalls).toEqual(["C:/Fake/NWN2"]);
  expect(tf.settled).toBe(false);
  expect(h.els.browseGame.disabled).toBe(true);
  gate.resolve();
  await first;
  await second;
  await flush();
  expect(tf.settled).toBe(true);
  expect(h.verifyCalls).toEqual(["C:/Fake/NWN2"]);
  expect(h.els.gamePath.value).toBe("C:/Fake/NWN2");
  expect(h.els.browseGame.disabled).toBe(false);
});

test("cancel callback resolves without verification and re-enables the button", async () => {
  const h = await makeHarness();
  const first = h.browse();
  const second = h.browse();
  expect(h.ipc).toEqual(["pick-folder"]);
  expect(h.els.browseGame.disabled).toBe(true);
  h.picked("pick-fake", null);
  await first;
  await second;
  expect(h.verifyCalls).toEqual([]);
  expect(h.els.browseGame.disabled).toBe(false);
  expect(h.msgs.some((m) => m.kind === "warn")).toBe(true);
  expect(h.getPendingPick()).toBeNull();
});

test("native pick timeout cleans pending state so a fresh pick sends a new IPC", async () => {
  const h = await makeHarness();
  const p1 = h.pick("");
  expect(h.ipc).toEqual(["pick-folder"]);
  h.fireTimers();
  expect(await p1).toBeNull();
  expect(h.getPendingPick()).toBeNull();
  expect(h.timers.size).toBe(0);
  const p2 = h.pick("");
  expect(h.ipc).toEqual(["pick-folder", "pick-folder"]);
  h.picked("pick-fake", "C:/Fake/NWN2");
  expect(await p2).toBe("C:/Fake/NWN2");
});

test("browse timeout re-enables the button and does not verify", async () => {
  const h = await makeHarness();
  const pending = h.browse();
  expect(h.els.browseGame.disabled).toBe(true);
  h.fireTimers();
  await pending;
  expect(h.verifyCalls).toEqual([]);
  expect(h.els.browseGame.disabled).toBe(false);
  expect(h.getPendingPick()).toBeNull();
});

test("ipc failure resolves null, cleans state, and a later pick can succeed", async () => {
  const h = await makeHarness({ ipcThrows: true });
  expect(await h.pick("")).toBeNull();
  expect(h.getPendingPick()).toBeNull();
  expect(h.timers.size).toBe(0);
  h.ipcThrows = false;
  const p2 = h.pick("");
  expect(h.ipc.length).toBe(2);
  h.picked("pick-fake", "C:/Fake/NWN2");
  expect(await p2).toBe("C:/Fake/NWN2");
});

test("plain-browser server fallback is preserved and overlapping calls coalesce", async () => {
  const h = await makeHarness({ plainBrowser: true, serverPayload: { path: "C:/Fake/NWN2" } });
  const first = h.browse();
  const second = h.browse();
  await first;
  await second;
  expect(h.ipc).toEqual([]);
  expect(h.apiCalls).toBe(1);
  expect(h.verifyCalls).toEqual(["C:/Fake/NWN2"]);
  expect(h.els.gamePath.value).toBe("C:/Fake/NWN2");
  expect(h.els.browseGame.disabled).toBe(false);
});

test("manual fallback message and button re-enable when the server picker returns no path", async () => {
  const h = await makeHarness({ plainBrowser: true, serverPayload: {} });
  await h.browse();
  expect(h.apiCalls).toBe(1);
  expect(h.verifyCalls).toEqual([]);
  expect(h.els.browseGame.disabled).toBe(false);
  expect(h.msgs.some((m) => m.text.includes("Type or paste"))).toBe(true);
});

test("server picker failure still falls back manually and re-enables the button", async () => {
  const h = await makeHarness({ plainBrowser: true, serverThrows: true });
  await h.browse();
  expect(h.verifyCalls).toEqual([]);
  expect(h.els.browseGame.disabled).toBe(false);
  expect(h.msgs.some((m) => m.text.includes("Type or paste"))).toBe(true);
});


test("synchronous launcher reply clears its timer and allows a later pick", async () => {
  const h = await makeHarness();
  if (!h.win.ipc) throw new Error("fixture IPC missing");
  h.win.ipc.postMessage = (msg) => { h.ipc.push(msg); h.picked("pick-fake", "C:/Fake/Chosen"); };
  expect(await h.pick("")).toBe("C:/Fake/Chosen");
  expect(h.timers.size).toBe(0);
  expect(await h.pick("")).toBe("C:/Fake/Chosen");
  expect(h.ipc).toHaveLength(2);
});
