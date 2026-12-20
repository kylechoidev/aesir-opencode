import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CoordClient, CoordError } from "../../src/aesir/coord_client";
import { clExePath } from "../../src/aesir/kit_setup";
import {
  AesirController,
  createAesirRouter,
  createAesirStaticRouter,
  HttpProblem,
  type WorkerPoolLike,
  type WorkerStartOptions,
} from "../../src/aesir/routes";
import type { WorkerPoolState, WorkerSlot } from "../../src/aesir/types";

const TOKEN = "fixture-launcher-token";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function errorCode(value: unknown): unknown {
  return field(field(value, "error"), "code");
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

class FakePool implements WorkerPoolLike {
  readonly starts: WorkerStartOptions[] = [];
  private state: WorkerPoolState = {
    running: false,
    phase: "paused",
    workers: [],
    matches: 0,
    bytes: 0,
    assists: 0,
    api_calls: 0,
    attempts: 0,
    caps: { max_api_calls_session: 2000, max_matches_session: 50 },
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    total_tokens: 0,
    tokens_per_sec: 0,
    latest_quip: null,
  };

  async start(opts: WorkerStartOptions): Promise<WorkerPoolState> {
    this.starts.push({ ...opts });
    const workers: WorkerSlot[] = [];
    for (let i = 1; i <= opts.workers; i += 1) {
      workers.push({
        index: i,
        agent_id: `fixture-agent-${i}`,
        state: "idle",
        current: null,
        session_id: null,
        phase: "idle",
        binary: null,
        unit: null,
        unit_size: null,
        current_action: null,
        started_at: null,
        steps: 0,
        checks: 0,
        best_pct: 0,
      });
    }
    this.state = {
      ...this.state,
      running: true,
      phase: "running",
      workers,
      caps: {
        max_api_calls_session: opts.maxApiCallsSession,
        max_matches_session: opts.maxMatchesSession,
      },
    };
    return this.state;
  }

  async stop(): Promise<WorkerPoolState> {
    this.state = { ...this.state, running: false, phase: "paused" };
    return this.state;
  }

  getState(): WorkerPoolState {
    return this.state;
  }

  async giveupActive(_reason: string): Promise<void> {
    this.state = { ...this.state, running: false, phase: "paused" };
  }
}

interface Fixture {
  controller: AesirController;
  pool: FakePool;
  cleanup: () => Promise<void>;
}

async function seedCaps(controller: AesirController, maxApiCalls: number, maxMatches: number): Promise<void> {
  await controller.configStore.save({
    providerId: "fixture-provider",
    model: "fixture-model",
    modelByProvider: { "fixture-provider": "fixture-model" },
    workerCount: 1,
    maxApiCalls,
    maxMatches,
    gameDir: "/fixture/game",
  });
}

async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "aesir-support-http-"));
  const cleanup = async (): Promise<void> => {
    await rm(root, { recursive: true, force: true });
  };
  try {
    const workspace = join(root, "workspace");
    await mkdir(join(workspace, "scripts"), { recursive: true });
    await writeFile(join(workspace, "kit_manifest.json"), JSON.stringify({ kit_version: "fixture-1" }), "utf8");
    await writeFile(join(workspace, "scripts", "nwn2check.py"), "# authored fixture\n", "utf8");
    const clPath = clExePath(workspace);
    await mkdir(dirname(clPath), { recursive: true });
    await writeFile(clPath, "fixture compiler placeholder", "utf8");

    const pool = new FakePool();
    const controller = new AesirController({
      dataDir: join(root, "data"),
      workspace,
      coordClient: null,
      pool,
      launcherToken: TOKEN,
      openBrowser: () => false,
      verifyFn: async (folder) => ({
        ok: true,
        folder,
        verified_files: {},
        verifiedFiles: {},
        mismatched_files: [],
        mismatchedFiles: [],
        core_count: 0,
        coreCount: 0,
        is_wrong_version: false,
        isWrongVersion: false,
        locked_files: [],
        lockedFiles: [],
        message: "authored fixture verification",
      }),
    });
    // Drain the constructor's fire-and-forget disk probe before seeding so
    // the manual refresh below is the last writer of setup state.
    await controller.refreshDiskSetup();
    await seedCaps(controller, 456, 11);
    await controller.refreshDiskSetup();
    const status = controller.getStatus();
    expect(status.setup.stage).toBe("done");
    expect(status.setup.toolchain_ok).toBe(true);
    expect(status.setup.game?.ok).toBe(true);
    return { controller, pool, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function postJson(router: ReturnType<typeof createAesirRouter>, path: string, body: string): Promise<Response> {
  return router.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body,
  });
}

async function jsonBody(response: Response): Promise<unknown> {
  const value: unknown = await response.json();
  return value;
}

describe("invalid JSON bodies", () => {
  test("malformed and non-object bodies are 400 invalid_json with no side effects", async () => {
    const fixture = await makeFixture();
    try {
      const router = createAesirRouter(fixture.controller);
      const malformed = await postJson(router, "/config", "{not-json");
      expect(malformed.status).toBe(400);
      expect(errorCode(await jsonBody(malformed))).toBe("invalid_json");
      const loaded = await fixture.controller.configStore.load();
      expect(loaded.maxApiCalls).toBe(456);
      expect(loaded.maxMatches).toBe(11);

      const arrayBody = await postJson(router, "/worker/start", "[]");
      expect(arrayBody.status).toBe(400);
      expect(errorCode(await jsonBody(arrayBody))).toBe("invalid_json");
      expect(fixture.pool.starts).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("session caps", () => {
  test("saveConfig: positive kept, null means unlimited, negative falls back", async () => {
    const fixture = await makeFixture();
    try {
      const cases: ReadonlyArray<{ body: Record<string, unknown>; api: number; matches: number }> = [
        { body: { maxApiCalls: 123, maxMatches: 7 }, api: 123, matches: 7 },
        { body: { maxApiCalls: null, maxMatches: "0" }, api: 0, matches: 0 },
        { body: { maxApiCalls: -5, maxMatches: "-3" }, api: 456, matches: 11 },
      ];
      for (const item of cases) {
        await seedCaps(fixture.controller, 456, 11);
        const saved = await fixture.controller.saveConfig(item.body);
        expect(saved.maxApiCalls).toBe(item.api);
        expect(saved.maxMatches).toBe(item.matches);
      }
    } finally {
      await fixture.cleanup();
    }
  });

  test("startWorker forwards the same cap semantics to the injected pool", async () => {
    const fixture = await makeFixture();
    try {
      await seedCaps(fixture.controller, 2000, 50);
      const positive = await fixture.controller.startWorker({
        provider_id: "fixture-provider",
        model_id: "fixture-model",
        maxApiCalls: 123,
        maxMatches: 7,
      });
      expect(positive.pool.caps).toEqual({ max_api_calls_session: 123, max_matches_session: 7 });
      expect(fixture.pool.starts[fixture.pool.starts.length - 1]?.maxApiCallsSession).toBe(123);
      await fixture.controller.stopWorker();

      await seedCaps(fixture.controller, 2000, 50);
      const negative = await fixture.controller.startWorker({
        provider_id: "fixture-provider",
        model_id: "fixture-model",
        maxApiCalls: -5,
        maxMatches: "-2",
      });
      expect(negative.pool.caps).toEqual({ max_api_calls_session: 2000, max_matches_session: 50 });
      await fixture.controller.stopWorker();

      await seedCaps(fixture.controller, 2000, 50);
      const nulled = await fixture.controller.startWorker({
        provider_id: "fixture-provider",
        model_id: "fixture-model",
        max_api_calls_session: null,
        maxApiCalls: 999,
        max_matches_session: null,
        maxMatches: 888,
      });
      expect(nulled.pool.caps).toEqual({ max_api_calls_session: 0, max_matches_session: 0 });
      await fixture.controller.stopWorker();
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("shutdown", () => {
  test("start after shutdown is rejected 503 shutting_down before pool or config writes", async () => {
    const fixture = await makeFixture();
    try {
      await seedCaps(fixture.controller, 222, 22);
      await fixture.controller.shutdown();
      const failure = await captureError(
        fixture.controller.startWorker({
          provider_id: "fixture-provider",
          model_id: "fixture-model",
          maxApiCalls: 777,
          maxMatches: 77,
        }),
      );
      expect(failure).toBeInstanceOf(HttpProblem);
      if (failure instanceof HttpProblem) {
        expect(failure.status).toBe(503);
        expect(failure.code).toBe("shutting_down");
      }
      expect(fixture.pool.starts).toHaveLength(0);
      const loaded = await fixture.controller.configStore.load();
      expect(loaded.maxApiCalls).toBe(222);
      expect(loaded.maxMatches).toBe(22);

      const router = createAesirRouter(fixture.controller);
      const response = await postJson(
        router,
        "/worker/start",
        JSON.stringify({ provider_id: "fixture-provider", model_id: "fixture-model", maxApiCalls: 777 }),
      );
      expect(response.status).toBe(503);
      expect(errorCode(await jsonBody(response))).toBe("shutting_down");
      expect(fixture.pool.starts).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("coordinator HTML classification", () => {
  function clientFor(body: string, contentType: string): CoordClient {
    const fetchImpl: typeof fetch = Object.assign(
      async () => new Response(body, { status: 200, headers: { "content-type": contentType } }),
      { preconnect: () => undefined },
    );
    return new CoordClient({ baseUrl: "https://coord.invalid", fetchImpl });
  }

  test("valid JSON mislabelled text/html parses; an HTML fragment is html_response", async () => {
    const valid = await clientFor(JSON.stringify({ ok: true, fixture: 1 }), "text/html; charset=utf-8").fetchProgress();
    expect(valid).toEqual({ ok: true, fixture: 1 });

    const failure = await captureError(
      clientFor("<div>please sign in</div>", "text/html").fetchProgress(),
    );
    expect(failure).toBeInstanceOf(CoordError);
    if (failure instanceof CoordError) {
      expect(failure.code).toBe("html_response");
      expect(failure.status).toBe(200);
    }
  });
});

describe("coordinator per-request timeout", () => {
  test("listUnits timeoutMs overrides the client default and stays off the wire", async () => {
    const calls: unknown[] = [];
    // Deferred, abort-aware stub: it settles only when the client's
    // AbortSignal fires, so no fixed delay is involved in the test.
    const fetchImpl: typeof fetch = Object.assign(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      calls.push(init?.body ?? null);
      const signal = init?.signal;
      await new Promise<never>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")),
          { once: true },
        );
      });
      throw new Error("unreachable: the deferred fetch only settles on abort");
    }, { preconnect: () => undefined });
    const client = new CoordClient({
      baseUrl: "https://coord.invalid",
      apiKey: "ak_fixture_key",
      fetchImpl,
      timeoutMs: 600,
    });
    const failure = await captureError(
      client.listUnits({ binary: "nwn2main", sizeBand: "small", toolchainId: "tc1", limit: 5, timeoutMs: 25 }),
    );
    expect(failure).toBeInstanceOf(CoordError);
    if (failure instanceof CoordError) {
      expect(failure.code).toBe("timeout");
      expect(failure.message).toContain("timed out after 25ms");
    }
    expect(calls).toHaveLength(1);
    const wireBody: unknown = typeof calls[0] === "string" ? JSON.parse(calls[0]) : null;
    expect(field(wireBody, "binary")).toBe("nwn2main");
    expect(field(wireBody, "size_band")).toBe("small");
    expect(isRecord(wireBody) && "timeoutMs" in wireBody).toBe(false);
    expect(isRecord(wireBody) && "signal" in wireBody).toBe(false);
  });
});

describe("static router", () => {
  test("malformed percent-encoding is a clean 4xx, never the SPA index or a URIError", async () => {
    const uiDir = await mkdtemp(join(tmpdir(), "aesir-static-http-"));
    try {
      const index = "<!doctype html><main>INDEX_FIXTURE</main>";
      await writeFile(join(uiDir, "index.html"), index, "utf8");
      const router = createAesirStaticRouter(uiDir);
      for (const path of ["/%zz", "/%E0%A4%A", "/missing%E0%A4%A.js"]) {
        const response = await router.request(`http://localhost${path}`);
        expect([400, 404]).toContain(response.status);
        const body = await response.text();
        expect(body).not.toContain("INDEX_FIXTURE");
        expect(body).not.toContain("URIError");
      }
    } finally {
      await rm(uiDir, { recursive: true, force: true });
    }
  });

  test("exact /auth is delegated (404), never the SPA index", async () => {
    const uiDir = await mkdtemp(join(tmpdir(), "aesir-static-auth-"));
    try {
      await writeFile(join(uiDir, "index.html"), "<!doctype html><main>INDEX_FIXTURE</main>", "utf8");
      const router = createAesirStaticRouter(uiDir);
      for (const path of ["/auth", "/auth/callback"]) {
        const response = await router.request(`http://localhost${path}`);
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain("INDEX_FIXTURE");
      }
    } finally {
      await rm(uiDir, { recursive: true, force: true });
    }
  });
});
