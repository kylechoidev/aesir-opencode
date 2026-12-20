import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";
import { formatBytes } from "../../../aesir-ui/graph.js";

const CHUNK = 512 * 1024;

type UploadRequest = { method: string; headers: Record<string, string>; body: Blob; signal?: AbortSignal };
type UploadResponse = { ok: boolean; status: number; text: () => Promise<string> };
type FetchCall = { url: string; init: UploadRequest };
type Tracked = { settled: boolean; error: Error | undefined };

function makeAbortError() {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

async function flush() {
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return true;
    await flush();
  }
  return condition();
}

function track(promise: Promise<unknown>): Tracked {
  const tracked: Tracked = { settled: false, error: undefined };
  promise.then(
    () => { tracked.settled = true; },
    (error: unknown) => { tracked.settled = true; tracked.error = error instanceof Error ? error : new Error(String(error)); },
  );
  return tracked;
}

function makeFile(size: number, name = "VC.iso") {
  const blob = new Blob([new Uint8Array(size)]);
  return {
    name,
    size: blob.size,
    slice: (start: number, end: number) => blob.slice(start, end),
  };
}

function sliceSource(source: string, startMarker: string, endMarker: string) {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error("missing start marker: " + startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) throw new Error("missing end marker: " + endMarker);
  return source.slice(start, end);
}

async function makeHarness(fetchImpl: (url: string, init: UploadRequest) => Promise<UploadResponse>) {
  const source = await readFile(join(import.meta.dir, "../../../aesir-ui/app.js"), "utf8");
  const toolchainMatch = source.match(/const TOOLCHAIN_INSTALLER_NAMES = \[.*?\];/s);
  if (!toolchainMatch) throw new Error("missing TOOLCHAIN_INSTALLER_NAMES");
  const scrubCode = sliceSource(source, "export function scrub(text)", "\nfunction clock(ts)").replace("export function scrub", "function scrub");
  const resolveCode = sliceSource(source, "function resolveImportTarget(fileName, chosen)", "\nfunction importSuccessMsg");
  const successCode = sliceSource(source, "function importSuccessMsg(name)", "\n/**\n * Stream a picked file");
  const chunkedCode = sliceSource(source, "async function importFileChunked(file)", "\n/** Instant server-side copy");
  const code = [toolchainMatch[0], scrubCode, resolveCode, successCode, chunkedCode].join("\n") + "\n;globalThis.__uploadFns = { importFileChunked };\n";

  const calls: FetchCall[] = [];
  const progress: string[] = [];
  const messages: { text: string; kind: string }[] = [];
  const activities: string[] = [];
  let downloadsCalls = 0;
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let nextTimer = 1;

  const recordingFetch = (url: string, init: UploadRequest) => {
    calls.push({ url: String(url), init });
    return fetchImpl(String(url), init);
  };

  const sandbox = {
    fetch: recordingFetch,
    setTimeout: (cb: () => void, ms: number) => { const id = nextTimer++; timers.set(id, { cb, ms }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    AbortController,
    URLSearchParams,
    console,
    els: { importInstallerTarget: { value: "" }, importInstallerMsg: {} },
    setMsg: (_el: unknown, text: string, kind = "") => { messages.push({ text: String(text), kind }); },
    setImportMsg: (text: string) => { progress.push(String(text)); },
    loadDownloads: async () => { downloadsCalls++; },
    addActivity: (text: string) => { activities.push(String(text)); },
    logTech: () => {},
    formatBytes,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "app.js-extract" });

  return {
    importFileChunked: (sandbox as typeof sandbox & { __uploadFns: { importFileChunked: (file: ReturnType<typeof makeFile>) => Promise<void> } }).__uploadFns.importFileChunked,
    calls,
    progress,
    messages,
    activities,
    downloads: () => downloadsCalls,
    pendingTimers: () => timers.size,
    fireTimers: () => {
      const pending = Array.from(timers.values());
      timers.clear();
      for (const timer of pending) timer.cb();
    },
    cleanup: () => { timers.clear(); },
  };
}

function okEmpty() {
  return { ok: true, status: 200, text: async () => "" };
}

function stallOnAbort(init: UploadRequest) {
  return new Promise<never>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) { reject(makeAbortError()); return; }
    signal?.addEventListener?.("abort", () => reject(makeAbortError()), { once: true });
  });
}

test("normal multi-chunk upload succeeds with empty success bodies", async () => {
  const h = await makeHarness(async () => okEmpty());
  try {
    await h.importFileChunked(makeFile(CHUNK + 10));
    expect(h.calls.length).toBe(2);
    const first = new URL(h.calls[0].url, "http://127.0.0.1");
    const second = new URL(h.calls[1].url, "http://127.0.0.1");
    expect(first.pathname).toBe("/aesir/setup/import-installer");
    expect(first.searchParams.get("filename")).toBe("VC.iso");
    expect(first.searchParams.get("offset")).toBe("0");
    expect(first.searchParams.get("finish")).toBe("0");
    expect(second.searchParams.get("offset")).toBe(String(CHUNK));
    expect(second.searchParams.get("finish")).toBe("1");
    expect(h.calls[0].init.method).toBe("POST");
    expect(h.calls[0].init.headers["Content-Type"]).toBe("application/octet-stream");
    expect(h.calls[0].init.body.size).toBe(CHUNK);
    expect(h.calls[1].init.body.size).toBe(10);
    expect(h.progress[h.progress.length - 1]).toContain("100%");
    expect(h.messages.some((m) => m.kind === "ok" && m.text.includes("Imported VC.iso"))).toBe(true);
    expect(h.downloads()).toBe(1);
    expect(h.pendingTimers()).toBe(0);
  } finally { h.cleanup(); }
});

test("stalled fetch times out without advancing offset, progress, or retrying", async () => {
  const h = await makeHarness(async (_url, init) => stallOnAbort(init));
  try {
    const tracked = track(h.importFileChunked(makeFile(CHUNK + 10)));
    expect(await waitFor(() => h.calls.length === 1 && h.pendingTimers() === 1)).toBe(true);
    h.fireTimers();
    expect(await waitFor(() => tracked.settled)).toBe(true);
    expect(String(tracked.error?.message ?? "")).toMatch(/timed out/i);
    expect(String(tracked.error?.message ?? "")).not.toContain("Couldn't reach");
    expect(h.calls.length).toBe(1);
    expect(h.progress.length).toBe(1);
    expect(h.progress[0]).toContain("0%");
    expect(h.downloads()).toBe(0);
    expect(h.pendingTimers()).toBe(0);
  } finally { h.cleanup(); }
});

test("stalled response body times out on a later chunk without advancing past it", async () => {
  let count = 0;
  const h = await makeHarness(async (_url, init) => {
    count++;
    if (count === 1) return okEmpty();
    return { ok: true, status: 200, text: () => stallOnAbort(init) };
  });
  try {
    const tracked = track(h.importFileChunked(makeFile(CHUNK * 3 + 10)));
    expect(await waitFor(() => h.calls.length === 2 && h.pendingTimers() === 1)).toBe(true);
    h.fireTimers();
    expect(await waitFor(() => tracked.settled)).toBe(true);
    expect(String(tracked.error?.message ?? "")).toMatch(/timed out/i);
    expect(h.calls.length).toBe(2);
    expect(h.progress.join("\n")).toContain("33%");
    expect(h.progress.join("\n")).not.toContain("67%");
    expect(h.downloads()).toBe(0);
    expect(h.pendingTimers()).toBe(0);
  } finally { h.cleanup(); }
});

test("transport failure is distinguished from a timeout and does not advance", async () => {
  const h = await makeHarness(async () => { throw new TypeError("socket closed"); });
  try {
    const tracked = track(h.importFileChunked(makeFile(CHUNK + 10)));
    expect(await waitFor(() => tracked.settled)).toBe(true);
    expect(String(tracked.error?.message ?? "")).toContain("Couldn't reach");
    expect(String(tracked.error?.message ?? "")).not.toMatch(/timed out/i);
    expect(h.calls.length).toBe(1);
    expect(h.progress.length).toBe(1);
    expect(h.progress[0]).toContain("0%");
    expect(h.downloads()).toBe(0);
    expect(h.pendingTimers()).toBe(0);
  } finally { h.cleanup(); }
});

test("hash mismatch semantics are preserved without advancing", async () => {
  const h = await makeHarness(async () => ({
    ok: false,
    status: 409,
    text: async () => JSON.stringify({ error: { code: "hash_mismatch", message: "hash mismatch" } }),
  }));
  try {
    const tracked = track(h.importFileChunked(makeFile(CHUNK + 10)));
    expect(await waitFor(() => tracked.settled)).toBe(true);
    expect(String(tracked.error?.message ?? "")).toMatch(/Hash mismatch/);
    expect(h.calls.length).toBe(1);
    expect(h.progress.length).toBe(1);
    expect(h.progress[0]).toContain("0%");
    expect(h.downloads()).toBe(0);
    expect(h.pendingTimers()).toBe(0);
  } finally { h.cleanup(); }
});
