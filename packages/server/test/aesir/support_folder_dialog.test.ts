import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";

function deferred() {
  let resolve: (value?: any) => void = () => {};
  const promise = new Promise<any>((res) => { resolve = res; });
  return { promise, resolve };
}

async function flush(times = 40) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function track(promise: any) {
  const state: any = { settled: false, value: undefined };
  Promise.resolve(promise).then((value) => { state.settled = true; state.value = value; }, () => { state.settled = true; });
  return state;
}

async function makeHarness(opts: any = {}) {
  const src = await readFile(join(import.meta.dir, "../../../aesir-ui/app.js"), "utf8");
  const start = src.indexOf("let pendingPick");
  const browseStart = src.indexOf("async function browseForGame");
  const kitStart = src.indexOf("kit setup", browseStart);
  const end = src.lastIndexOf("/*", kitStart);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(browseStart).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(browseStart);
  const slice = src.slice(start, end);
  const timers = new Map<number, any>();
  let nextTimer = 1;
  const harness: any = {
    ipc: [] as string[],
    ipcThrows: Boolean(opts.ipcThrows),
    apiCalls: 0,
    verifyCalls: [] as string[],
    msgs: [] as any[],
    focusCount: 0,
    win: {} as any,
    els: null as any,
    timers,
    fireTimers: () => { const cbs = [...timers.values()]; timers.clear(); for (const cb of cbs) cb(); },
  };
  harness.els = {
    gamePath: { value: opts.initialPath ?? "", focus: () => { harness.focusCount++; } },
    browseGame: { disabled: false },
    gameMsg: { textContent: "", className: "" },
  };
  if (!opts.plainBrowser) {
    harness.win.ipc = { postMessage: (msg: string) => { harness.ipc.push(String(msg)); if (harness.ipcThrows) throw new Error("fake ipc failure"); } };
  }
  const sandbox: any = {
    window: harness.win,
    els: harness.els,
    setMsg: (el: any, text: any, kind: any = "") => { harness.msgs.push({ text: String(text ?? ""), kind: String(kind ?? "") }); if (el) el.textContent = String(text ?? ""); },
    logTech: () => {},
    api: async () => { harness.apiCalls++; if (opts.serverThrows) throw new Error("fake server picker failure"); return opts.serverPayload ?? {}; },
    unwrap: (payload: any) => payload ?? {},
    verifyGame: async (path: string) => { harness.verifyCalls.push(String(path)); if (opts.verifyGate) await opts.verifyGate; return { ok: true }; },
    setTimeout: (cb: any) => { const id = nextTimer++; timers.set(id, cb); return id; },
    clearTimeout: (id: any) => { timers.delete(Number(id)); },
    console,
  };
  const context = createContext(sandbox);
  const suffix = "\n;globalThis.__harness = { pickFolderNative, browseForGame };";
  runInContext(slice + suffix, context, { filename: "app.js" });
  harness.pick = sandbox.__harness.pickFolderNative;
  harness.browse = sandbox.__harness.browseForGame;
  harness.getPendingPick = () => { try { return runInContext("pendingPick", context); } catch { return null; } };
  return harness;
}

test("overlapping native picks coalesce to one IPC and both resolve the callback path", async () => {
  const h = await makeHarness();
  const p1 = h.pick("C:/Fake/Before");
  const p2 = h.pick("C:/Fake/Before");
  expect(h.ipc).toEqual(["pick-folder"]);
  expect(h.timers.size).toBe(1);
  h.win.__aesirFolderPicked("pick-fake", "C:/Fake/NWN2");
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
  h.win.__aesirFolderPicked("pick-fake", "C:/Fake/NWN2");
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
  h.win.__aesirFolderPicked("pick-fake", null);
  await first;
  await second;
  expect(h.verifyCalls).toEqual([]);
  expect(h.els.browseGame.disabled).toBe(false);
  expect(h.msgs.some((m: any) => m.kind === "warn")).toBe(true);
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
  h.win.__aesirFolderPicked("pick-fake", "C:/Fake/NWN2");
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
  h.win.__aesirFolderPicked("pick-fake", "C:/Fake/NWN2");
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
  expect(h.msgs.some((m: any) => m.text.includes("Type or paste"))).toBe(true);
});

test("server picker failure still falls back manually and re-enables the button", async () => {
  const h = await makeHarness({ plainBrowser: true, serverThrows: true });
  await h.browse();
  expect(h.verifyCalls).toEqual([]);
  expect(h.els.browseGame.disabled).toBe(false);
  expect(h.msgs.some((m: any) => m.text.includes("Type or paste"))).toBe(true);
});
