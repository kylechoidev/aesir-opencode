// Wave 6 / Agent 6B — multi-provider credential matrix.
//
// Verifies, for all 8 curated Aesir providers, the exact OpenCode runtime mapping:
//   Aesir id -> opencodeProviderId -> integrationID (POST /api/credential) ->
//   file write (opencode.json/auth.json) -> live credential payload (mock fetch).
//
// Truth source (see wave6_comms/01_provider_runtime_truth.md):
// - ModelResolver.prepare reads the credential from
//   `provider.integrationID ?? Integration.ID.make(selected.providerID)` — canonical is
//   NEVER used for credential lookup (meta_ember stays meta_ember, NOT meta).
// - POST /api/session sends { providerID: opencodeProviderId, id: modelId }.
// - buildOpenCodeProviderConfig writes OpenCode's NATIVE v2 config shape
//   (`providers.<opId>` with `package`, `canonical`, `settings.baseURL`) plus a native
//   `{providerID, model}` selection. The legacy V1 `provider`/`npm` shape is NOT used:
//   its migrator derives the package from `npm` only and drops `package`/`canonical`,
//   which sent `openrouter` and `meta_ember` to the generic OpenAI-compatible package.
//
// Section 4 runs the written config through the REAL core `ConfigNormalize.normalize`
// and `AISDKNative.rewrite` to prove each provider resolves to its exact runtime package.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Schema } from "effect";
import { Credential } from "@opencode/schema/credential";
import { ConfigNormalize } from "@opencode/core/config/normalize";
import { AISDKNative } from "@opencode/core/aisdk-native";
import { Provider } from "@opencode/core/provider";
import {
  AesirConfigStore,
  createDefaultConfig,
  syncToLiveCredential,
  syncToOpenCodeAuth,
} from "../../src/aesir/config";
import type { AesirConfig } from "../../src/aesir/config";
import { AESIR_PROVIDERS, buildOpenCodeProviderConfig, getAesirProvider } from "../../src/aesir/providers";

const CUSTOM_BASE_URL = "https://custom-host.example/v1";
const CUSTOM_MODEL = "custom-model-1";
const PASSWORD = "test-opencode-password";
const BASIC_AUTH = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`;

const PROVIDER_KEYS: Record<string, string> = {
  meta_ember: "sk-meta-matrix-key-1111",
  openrouter: "sk-or-v1-matrix-key-2222",
  opencode_go: "sk-go-matrix-key-3333",
  gemini: "AIza-matrix-key-4444",
  anthropic: "sk-ant-matrix-key-5555",
  openai: "sk-openai-matrix-key-6666",
  deepseek: "sk-deepseek-matrix-key-7777",
  custom: "sk-custom-matrix-key-8888",
};

interface Row {
  aesirId: string;
  opId: string;
  defaultModel: string | null;
  baseURL: string;
  canonical: string | null;
  pkg: string;
  npm: string;
  envVars: string[];
  catalogHasDefault: boolean;
  customBaseUrlEditable: boolean;
}

// catalogHasDefault reflects the bundled snapshot (packages/core/src/models-dev/snapshot.txt):
// anthropic claude-sonnet-4-5 and deepseek deepseek-chat are NOT present there today —
// they work because the config overlay defines them.
const ROWS: Row[] = [
  {
    aesirId: "meta_ember",
    opId: "meta_ember",
    defaultModel: "muse-ember-1.1",
    baseURL: "https://api.meta.ai/v1",
    canonical: "meta",
    pkg: "@opencode/ai/providers/meta/chat",
    npm: "@ai-sdk/openai-compatible",
    envVars: ["META_API_KEY", "META_MODEL_API_KEY"],
    catalogHasDefault: true,
    customBaseUrlEditable: false,
  },
  {
    aesirId: "openrouter",
    opId: "openrouter",
    defaultModel: "meta/muse-ember-1.1:free",
    baseURL: "https://openrouter.ai/api/v1",
    canonical: null,
    pkg: "@opencode/ai/providers/openrouter",
    npm: "@ai-sdk/openai-compatible",
    envVars: ["OPENROUTER_API_KEY"],
    catalogHasDefault: true,
    customBaseUrlEditable: false,
  },
  {
    aesirId: "opencode_go",
    opId: "opencode-go",
    defaultModel: "muse-ember-1.1-free",
    baseURL: "https://opencode.ai/inference/go/v1",
    canonical: null,
    pkg: "@opencode/ai/providers/openai-compatible",
    npm: "@ai-sdk/openai-compatible",
    envVars: ["OPENCODE_API_KEY"],
    catalogHasDefault: true,
    customBaseUrlEditable: false,
  },
  {
    aesirId: "gemini",
    opId: "google",
    defaultModel: "gemini-2.5-flash",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    canonical: null,
    pkg: "@opencode/ai/providers/google",
    npm: "@ai-sdk/google",
    envVars: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
    catalogHasDefault: true,
    customBaseUrlEditable: false,
  },
  {
    aesirId: "anthropic",
    opId: "anthropic",
    defaultModel: "claude-sonnet-4-5",
    baseURL: "https://api.anthropic.com/v1",
    canonical: null,
    pkg: "@opencode/ai/providers/anthropic",
    npm: "@ai-sdk/anthropic",
    envVars: ["ANTHROPIC_API_KEY"],
    catalogHasDefault: false,
    customBaseUrlEditable: false,
  },
  {
    aesirId: "openai",
    opId: "openai",
    defaultModel: "gpt-4.1",
    baseURL: "https://api.openai.com/v1",
    canonical: null,
    pkg: "@opencode/ai/providers/openai",
    npm: "@ai-sdk/openai",
    envVars: ["OPENAI_API_KEY"],
    catalogHasDefault: true,
    customBaseUrlEditable: false,
  },
  {
    aesirId: "deepseek",
    opId: "deepseek",
    defaultModel: "deepseek-chat",
    baseURL: "https://api.deepseek.com/v1",
    canonical: null,
    pkg: "@opencode/ai/providers/deepseek",
    npm: "@ai-sdk/openai-compatible",
    envVars: ["DEEPSEEK_API_KEY"],
    catalogHasDefault: false,
    customBaseUrlEditable: false,
  },
  {
    aesirId: "custom",
    opId: "custom",
    defaultModel: null,
    baseURL: CUSTOM_BASE_URL,
    canonical: null,
    pkg: "@opencode/ai/providers/openai-compatible",
    npm: "@ai-sdk/openai-compatible",
    envVars: [],
    catalogHasDefault: false,
    customBaseUrlEditable: true,
  },
];

function selectionFor(row: Row, apiKey?: string) {
  const base: Record<string, string> = { providerId: row.aesirId };
  if (row.defaultModel) base.model = row.defaultModel;
  if (row.aesirId === "custom") {
    base.model = CUSTOM_MODEL;
    base.customBaseURL = CUSTOM_BASE_URL;
  }
  if (apiKey) base.apiKey = apiKey;
  return base;
}

function configFor(row: Row): AesirConfig {
  const key = PROVIDER_KEYS[row.aesirId]!;
  const model = row.aesirId === "custom" ? CUSTOM_MODEL : row.defaultModel!;
  return {
    ...createDefaultConfig(),
    providerId: row.aesirId,
    model,
    modelByProvider: { [row.aesirId]: model },
    apiKeyByProvider: { [row.aesirId]: key },
    customBaseUrl: row.aesirId === "custom" ? CUSTOM_BASE_URL : "",
  };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "aesir-matrix-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: CapturedCall[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const captured: RequestInit = init ?? {};
    calls.push({ url: href, init: captured });
    return handler(href, captured);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// ---------------------------------------------------------------------------
// 1. Registry + builder matrix (all 8 providers)
// ---------------------------------------------------------------------------

describe("multi-provider credential matrix — registry & builder", () => {
  test("registry order and ids match the curated set (custom last)", () => {
    // Actual curated order in AESIR_PROVIDERS (meta_ember is 7th, custom last).
    expect(AESIR_PROVIDERS.map((p) => p.id)).toEqual([
      "openrouter",
      "opencode_go",
      "gemini",
      "anthropic",
      "openai",
      "deepseek",
      "meta_ember",
      "custom",
    ]);
    // ROWS covers the same SET (order-independent) — lookups use find(), not index.
    expect(new Set(AESIR_PROVIDERS.map((p) => p.id))).toEqual(new Set(ROWS.map((r) => r.aesirId)));
  });

  for (const row of ROWS) {
    test(`${row.aesirId} -> opencodeProviderId=${row.opId} (integrationID=${row.opId})`, () => {
      const preset = getAesirProvider(row.aesirId)!;
      expect(preset).toBeDefined();
      expect(preset.opencodeProviderId).toBe(row.opId);
      expect(preset.canonicalProviderId).toBe(row.canonical);
      expect(preset.customBaseUrlEditable).toBe(row.customBaseUrlEditable);
      if (row.aesirId !== "custom") expect(preset.baseURL).toBe(row.baseURL);
      expect(preset.defaultModel).toBe(row.defaultModel);
      expect(preset.npm).toBe(row.npm);
      expect(preset.package).toBe(row.pkg);
      expect(preset.envVars).toEqual(row.envVars);
    });

    test(`${row.aesirId} builder: modelRef, baseURL, key isolation`, () => {
      const key = PROVIDER_KEYS[row.aesirId]!;
      const cfg = buildOpenCodeProviderConfig(selectionFor(row, key));
      const model = row.aesirId === "custom" ? CUSTOM_MODEL : row.defaultModel!;

      expect(cfg.providerId).toBe(row.aesirId);
      expect(cfg.opencodeProviderId).toBe(row.opId);
      expect(cfg.model).toBe(model);
      expect(cfg.modelRef).toBe(`${row.opId}/${model}`);
      expect(cfg.defaultModel).toBe(cfg.modelRef);
      expect(cfg.coordinatorRef).toBe(`${row.aesirId}:${model}`);

      const block = cfg.providers[row.opId]!;
      expect(block).toBeDefined();
      expect(Object.keys(cfg.providers)).toEqual([row.opId]);
      expect(block.package).toBe(row.pkg);
      expect(block).not.toHaveProperty("npm");
      expect(block).not.toHaveProperty("options");
      expect(block.settings.baseURL).toBe(row.baseURL);
      expect(block.models).toEqual({ [model]: { name: expect.any(String) } });
      expect(cfg.opencodeConfig).toEqual({ providers: cfg.providers, model: { providerID: row.opId, model } });
      if (row.canonical) expect(block.canonical).toBe(row.canonical);
      else expect(block.canonical).toBeUndefined();
      if (row.envVars.length > 0) expect(block.env).toEqual(row.envVars);
      else expect(block.env).toBeUndefined();

      // Key lives ONLY in `auth`, keyed by the OpenCode id — never in the block.
      expect(cfg.auth).toEqual({ [row.opId]: { type: "api", key } });
      expect(JSON.stringify(cfg.providers)).not.toContain(key);
      expect(JSON.stringify(block)).not.toContain("apiKey");
    });
  }

  test("identity rules: google (not gemini), opencode-go (not opencode_go), meta_ember (not meta)", () => {
    expect(getAesirProvider("gemini")!.opencodeProviderId).toBe("google");
    expect(getAesirProvider("google")!.id).toBe("gemini");
    expect(getAesirProvider("opencode_go")!.opencodeProviderId).toBe("opencode-go");
    expect(getAesirProvider("opencode-go")!.id).toBe("opencode_go");
    expect(getAesirProvider("meta_ember")!.opencodeProviderId).toBe("meta_ember");
    expect(getAesirProvider("meta_ember")!.canonicalProviderId).toBe("meta");
    // The runtime reads credentials by providerID (or integrationID), never by canonical.
    expect(getAesirProvider("meta_ember")!.opencodeProviderId).not.toBe("meta");
  });

  test("bundled-catalog default-model gaps are documented (anthropic/deepseek rely on overlay)", () => {
    for (const row of ROWS) {
      expect(row.catalogHasDefault).toBe(
        ["anthropic", "deepseek", "custom"].includes(row.aesirId) ? false : true,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 2. File sync (syncToOpenCodeAuth) — all 8 providers
// ---------------------------------------------------------------------------

describe("multi-provider credential matrix — file sync", () => {
  test("every provider writes a secret-free opencode.json + 0600 auth.json", async () => {
    for (const row of ROWS) {
      await withTempDir(async (dir) => {
        const ocDir = path.join(dir, "opencode");
        const key = PROVIDER_KEYS[row.aesirId]!;
        const result = await syncToOpenCodeAuth(configFor(row), { configDir: ocDir });

        expect(result.providerId).toBe(row.aesirId);
        expect(result.opencodeProviderId).toBe(row.opId);
        expect(result.wroteAuth).toBe(true);

        const configText = await readFile(path.join(ocDir, "opencode.json"), "utf8");
        expect(configText).not.toContain(key);
        const ocConfig = JSON.parse(configText) as Record<string, unknown>;
        const model = row.aesirId === "custom" ? CUSTOM_MODEL : row.defaultModel!;
        expect(ocConfig.model).toEqual({ providerID: row.opId, model });
        expect(ocConfig.provider).toBeUndefined();

        const providers = ocConfig.providers as Record<string, Record<string, unknown>>;
        const block = providers[row.opId]!;
        expect(block).toBeDefined();
        const settings = block.settings as Record<string, unknown>;
        expect(settings.baseURL).toBe(row.baseURL);
        expect(settings.apiKey).toBeUndefined();
        expect(block.npm).toBeUndefined();
        expect(block.package).toBe(row.pkg);
        if (row.canonical) expect(block.canonical).toBe(row.canonical);

        const auth = JSON.parse(await readFile(path.join(ocDir, "auth.json"), "utf8")) as Record<string, unknown>;
        expect(auth[row.opId]).toEqual({ type: "api", key });

        if (process.platform !== "win32") {
          expect((await stat(path.join(ocDir, "auth.json"))).mode & 0o777).toBe(0o600);
        }
      });
    }
  });

  test("switching providers preserves the other provider's block + auth entries", async () => {
    await withTempDir(async (dir) => {
      const ocDir = path.join(dir, "opencode");
      const meta = configFor(ROWS.find((r) => r.aesirId === "meta_ember")!);
      const anth = configFor(ROWS.find((r) => r.aesirId === "anthropic")!);
      await syncToOpenCodeAuth(meta, { configDir: ocDir });
      await syncToOpenCodeAuth(anth, { configDir: ocDir });

      const ocConfig = JSON.parse(await readFile(path.join(ocDir, "opencode.json"), "utf8")) as Record<string, unknown>;
      const providers = ocConfig.providers as Record<string, Record<string, unknown>>;
      expect(providers.meta_ember).toBeDefined();
      expect(providers.anthropic).toBeDefined();
      expect(ocConfig.model).toEqual({ providerID: "anthropic", model: "claude-sonnet-4-5" });

      const auth = JSON.parse(await readFile(path.join(ocDir, "auth.json"), "utf8")) as Record<string, unknown>;
      expect(auth.meta_ember).toEqual({ type: "api", key: PROVIDER_KEYS.meta_ember });
      expect(auth.anthropic).toEqual({ type: "api", key: PROVIDER_KEYS.anthropic });
    });
  });

  test("custom: user baseURL + settings.provider marker survive the file write", async () => {
    await withTempDir(async (dir) => {
      const ocDir = path.join(dir, "opencode");
      await syncToOpenCodeAuth(configFor(ROWS.find((r) => r.aesirId === "custom")!), { configDir: ocDir });
      const ocConfig = JSON.parse(await readFile(path.join(ocDir, "opencode.json"), "utf8")) as Record<string, unknown>;
      const providers = ocConfig.providers as Record<string, Record<string, unknown>>;
      const settings = providers.custom?.settings as Record<string, unknown>;
      expect(settings.baseURL).toBe(CUSTOM_BASE_URL);
      expect(settings.provider).toBe("custom");
      expect(ocConfig.model).toEqual({ providerID: "custom", model: CUSTOM_MODEL });
      expect(JSON.stringify(ocConfig)).not.toContain(PROVIDER_KEYS.custom!);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Live credential sync (syncToLiveCredential) — created / existing / activated
// ---------------------------------------------------------------------------

describe("multi-provider credential matrix — live credential sync", () => {
  const BASE = "http://opencode.test:4096";

  test("created path: POST /api/credential uses opencodeProviderId as integrationID (all 8)", async () => {
    for (const row of ROWS) {
      const key = PROVIDER_KEYS[row.aesirId]!;
      const { fetchFn, calls } = mockFetch((url, init) => {
        if (init.method === "GET") return jsonResponse({ data: [] });
        const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
        // Must be accepted unchanged by the runtime's CreateInput schema.
        const decoded = Schema.decodeUnknownSync(Credential.CreateInput)({
          ...payload,
          id: "cred_test123",
        });
        expect(String(decoded.integrationID)).toBe(row.opId);
        expect(decoded.value).toEqual({ type: "key", key });
        expect(decoded.label).toBe("aesir");
        return jsonResponse({ data: { id: "cred_test123", integrationID: row.opId, label: "aesir", active: true, value: payload.value } });
      });

      const result = await syncToLiveCredential(configFor(row), {
        baseUrl: BASE,
        password: PASSWORD,
        fetchImpl: fetchFn,
      });

      expect(result.action).toBe("created");
      expect(result.providerId).toBe(row.aesirId);
      expect(result.opencodeProviderId).toBe(row.opId);
      expect(result.integrationID).toBe(row.opId);
      expect(result.model).toBe(row.aesirId === "custom" ? CUSTOM_MODEL : row.defaultModel!);
      expect(JSON.stringify(result)).not.toContain(key);

      expect(calls).toHaveLength(2);
      expect(calls[0]?.url).toBe(`${BASE}/api/credential`);
      expect(calls[0]?.init.method).toBe("GET");
      expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(BASIC_AUTH);
      expect(calls[1]?.url).toBe(`${BASE}/api/credential`);
      expect(calls[1]?.init.method).toBe("POST");
      expect((calls[1]?.init.headers as Record<string, string>).Authorization).toBe(BASIC_AUTH);
      const payload = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
      expect(payload).toEqual({
        integrationID: row.opId,
        value: { type: "key", key },
        label: "aesir",
      });
    }
  });

  test("existing path: identical ACTIVE credential is reused without a POST", async () => {
    for (const row of ROWS) {
      const key = PROVIDER_KEYS[row.aesirId]!;
      const { fetchFn, calls } = mockFetch(() =>
        jsonResponse({
          data: [
            {
              id: "cred_existing1",
              integrationID: row.opId,
              label: "aesir",
              active: true,
              value: { type: "key", key },
            },
          ],
        }),
      );
      const result = await syncToLiveCredential(configFor(row), {
        baseUrl: BASE,
        password: PASSWORD,
        fetchImpl: fetchFn,
      });
      expect(result.action).toBe("existing");
      expect(result.integrationID).toBe(row.opId);
      expect(result.credentialID).toBe("cred_existing1");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init.method).toBe("GET");
    }
  });

  test("activated path: identical INACTIVE credential is re-activated, not duplicated", async () => {
    for (const row of ROWS) {
      const key = PROVIDER_KEYS[row.aesirId]!;
      const { fetchFn, calls } = mockFetch((url, init) => {
        if (init.method === "GET") {
          return jsonResponse({
            data: [
              {
                id: "cred_inactive1",
                integrationID: row.opId,
                label: "aesir",
                active: false,
                value: { type: "key", key },
              },
            ],
          });
        }
        return jsonResponse({}, 204);
      });
      const result = await syncToLiveCredential(configFor(row), {
        baseUrl: BASE,
        password: PASSWORD,
        fetchImpl: fetchFn,
      });
      expect(result.action).toBe("activated");
      expect(result.integrationID).toBe(row.opId);
      expect(result.credentialID).toBe("cred_inactive1");
      expect(calls).toHaveLength(2);
      expect(calls[1]?.url).toBe(`${BASE}/api/credential/cred_inactive1/activate`);
      expect(calls[1]?.init.method).toBe("POST");
    }
  });

  test("list failure (409 from server) throws instead of silently POSTing", async () => {
    const row = ROWS.find((r) => r.aesirId === "openai")!;
    const { fetchFn, calls } = mockFetch(() => jsonResponse({ message: "conflict" }, 409));
    await expect(
      syncToLiveCredential(configFor(row), { baseUrl: BASE, password: PASSWORD, fetchImpl: fetchFn }),
    ).rejects.toThrow(/list failed/);
    expect(calls).toHaveLength(1);
  });

  test("no password => no Authorization header is sent", async () => {
    const row = ROWS.find((r) => r.aesirId === "openrouter")!;
    const { fetchFn, calls } = mockFetch(() =>
      jsonResponse({ data: [{ id: "c1", integrationID: row.opId, label: "aesir", active: true, value: { type: "key", key: PROVIDER_KEYS[row.aesirId] } }] }),
    );
    const result = await syncToLiveCredential(configFor(row), { baseUrl: BASE, fetchImpl: fetchFn });
    expect(result.action).toBe("existing");
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4. End-to-end store round-trip + custom preservation
// ---------------------------------------------------------------------------

describe("multi-provider credential matrix — store round-trip", () => {
  test("AesirConfigStore remembers keys/models per provider and threads customBaseUrl", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const ocDir = path.join(dir, "opencode");
      const store = new AesirConfigStore({ dir: dataDir });

      for (const row of ROWS) {
        await store.setApiKeyForProvider(row.aesirId, PROVIDER_KEYS[row.aesirId]!);
      }
      await store.save({
        customBaseUrl: CUSTOM_BASE_URL,
        modelByProvider: Object.fromEntries(ROWS.map((r) => [r.aesirId, r.aesirId === "custom" ? CUSTOM_MODEL : r.defaultModel!])),
      });

      // File side for custom through the store.
      await store.selectProvider("custom", CUSTOM_MODEL);
      const synced = await store.syncToOpenCodeAuth(undefined, { configDir: ocDir });
      expect(synced.opencodeProviderId).toBe("custom");
      expect(synced.modelRef).toBe(`custom/${CUSTOM_MODEL}`);
      const ocConfig = JSON.parse(await readFile(path.join(ocDir, "opencode.json"), "utf8")) as Record<string, unknown>;
      const providers = ocConfig.providers as Record<string, Record<string, unknown>>;
      expect((providers.custom?.settings as Record<string, unknown>).baseURL).toBe(CUSTOM_BASE_URL);

      // Live side for custom through the store must not throw (empty-preset baseURL trap).
      const { fetchFn, calls } = mockFetch((url, init) =>
        init.method === "GET"
          ? jsonResponse({ data: [] })
          : jsonResponse({ data: { id: "cred_custom1", integrationID: "custom", label: "aesir", active: true, value: { type: "key", key: PROVIDER_KEYS.custom } } }, 201),
      );
      const live = await store.syncToLiveCredential(undefined, { baseUrl: "http://opencode.test:4096", password: PASSWORD, fetchImpl: fetchFn });
      expect(live.action).toBe("created");
      expect(live.integrationID).toBe("custom");
      const payload = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
      expect(payload.integrationID).toBe("custom");

      // Switching back to anthropic restores its remembered model; keys untouched.
      const anth = await store.selectProvider("anthropic");
      expect(anth.model).toBe("claude-sonnet-4-5");
      expect(anth.apiKeyByProvider.anthropic).toBe(PROVIDER_KEYS.anthropic);
      expect(anth.apiKeyByProvider.custom).toBe(PROVIDER_KEYS.custom);
    });
  });

  test("meta_ember: live credential lands under meta_ember, never under canonical meta", async () => {
    const row = ROWS.find((r) => r.aesirId === "meta_ember")!;
    const { fetchFn, calls } = mockFetch((url, init) =>
      init.method === "GET"
        ? jsonResponse({ data: [] })
        : jsonResponse({ data: { id: "cred_meta1", integrationID: "meta_ember", label: "aesir", active: true, value: { type: "key", key: PROVIDER_KEYS.meta_ember } } }),
    );
    const result = await syncToLiveCredential(configFor(row), {
      baseUrl: "http://opencode.test:4096",
      password: PASSWORD,
      fetchImpl: fetchFn,
    });
    expect(result.integrationID).toBe("meta_ember");
    expect(result.integrationID).not.toBe("meta");
    const payload = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
    expect(payload.integrationID).toBe("meta_ember");
    expect(result.model).toBe("muse-ember-1.1");
  });

  afterEach(() => {
    // Guard against env leakage from provider probes flipping outcomes.
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENCODE_API_KEY;
    delete process.env.META_API_KEY;
    delete process.env.META_MODEL_API_KEY;
  });
});

// ---------------------------------------------------------------------------
// 4. Runtime package resolution through the REAL core config pipeline
//
// The written opencode.json is fed to core's `ConfigNormalize.normalize`, then each
// provider (and its configured model) goes through `AISDKNative.rewrite` exactly as the
// provider editor fold does (`packages/core/src/provider.ts` `update` / `models.update`).
// ---------------------------------------------------------------------------

type RuntimeTarget = {
  package?: string;
  canonical?: string;
  settings?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  models?: Record<string, { package?: string; canonical?: string; settings?: Record<string, unknown> }>;
};

function resolveRuntime(ocConfig: unknown) {
  const result = ConfigNormalize.normalize(ocConfig);
  if (result.type !== "normalized") throw new Error(`config rejected: ${JSON.stringify(result.diagnostics)}`);
  const providers = structuredClone(result.encoded.providers ?? {}) as Record<string, RuntimeTarget>;
  const resolved = Object.fromEntries(
    Object.entries(providers).map(([providerID, provider]) => {
      AISDKNative.rewrite(provider, {
        builtins: Provider.builtinPackages,
        specifier: provider.package,
        providerID,
        canonical: provider.canonical,
      });
      const models = Object.fromEntries(
        Object.entries(provider.models ?? {}).map(([modelID, model]) => {
          const target = { ...model };
          AISDKNative.rewrite(target, {
            builtins: Provider.builtinPackages,
            specifier: target.package ?? provider.package,
            providerID,
            canonical: target.canonical ?? provider.canonical,
            modelID,
          });
          return [modelID, target.package ?? provider.package];
        }),
      );
      return [providerID, { ...provider, modelPackages: models }];
    }),
  );
  return { resolved, encoded: result.encoded, diagnostics: result.diagnostics };
}

describe("multi-provider credential matrix — runtime package resolution (real core normalize + rewrite)", () => {
  for (const row of ROWS) {
    test(`${row.aesirId} resolves to exactly ${row.pkg} with integrationID=${row.opId}`, async () => {
      await withTempDir(async (dir) => {
        const ocDir = path.join(dir, "opencode");
        await syncToOpenCodeAuth(configFor(row), { configDir: ocDir });
        const written = JSON.parse(await readFile(path.join(ocDir, "opencode.json"), "utf8")) as unknown;
        const runtime = resolveRuntime(written);
        const model = row.aesirId === "custom" ? CUSTOM_MODEL : row.defaultModel!;

        expect(runtime.diagnostics).toEqual([]);
        // The providers map key is the configured provider id, which core uses as the
        // integration (credential) id — the same id syncToLiveCredential POSTs.
        expect(Object.keys(runtime.resolved)).toEqual([row.opId]);
        const provider = runtime.resolved[row.opId]!;
        expect(provider).not.toHaveProperty("integrationID");
        expect(provider.package).toBe(row.pkg);
        expect(provider.modelPackages).toEqual({ [model]: row.pkg });
        expect(provider.canonical).toBe(row.canonical ?? undefined);
        expect(provider.settings?.baseURL).toBe(row.baseURL);
        expect(runtime.encoded.model).toEqual({ providerID: row.opId, model });
        expect(JSON.stringify(runtime.encoded)).not.toContain(PROVIDER_KEYS[row.aesirId]!);
      });
    });
  }

  test("the two previously-broken providers no longer fall back to generic openai-compatible", () => {
    for (const aesirId of ["openrouter", "meta_ember"]) {
      const cfg = buildOpenCodeProviderConfig(selectionFor(ROWS.find((r) => r.aesirId === aesirId)!));
      const provider = resolveRuntime(cfg.opencodeConfig).resolved[cfg.opencodeProviderId]!;
      expect(provider.package).not.toBe("@opencode/ai/providers/openai-compatible");
    }
    const meta = resolveRuntime(
      buildOpenCodeProviderConfig(selectionFor(ROWS.find((r) => r.aesirId === "meta_ember")!)).opencodeConfig,
    ).resolved.meta_ember!;
    expect(meta.package).toBe("@opencode/ai/providers/meta/chat");
    expect(meta.canonical).toBe("meta");
    expect(Provider.builtinPackages.has(meta.package!)).toBe(true);
  });

  test("custom keeps the user's baseURL and its provider identity through rewrite", () => {
    const cfg = buildOpenCodeProviderConfig(selectionFor(ROWS.find((r) => r.aesirId === "custom")!));
    const custom = resolveRuntime(cfg.opencodeConfig).resolved.custom!;
    expect(custom.package).toBe("@opencode/ai/providers/openai-compatible");
    expect(custom.settings).toEqual({ baseURL: CUSTOM_BASE_URL, provider: "custom" });
  });

  test("all 8 providers coexist in one file: each resolves independently, no conflicts", async () => {
    await withTempDir(async (dir) => {
      const ocDir = path.join(dir, "opencode");
      for (const row of ROWS) await syncToOpenCodeAuth(configFor(row), { configDir: ocDir });
      const runtime = resolveRuntime(JSON.parse(await readFile(path.join(ocDir, "opencode.json"), "utf8")));
      expect(runtime.diagnostics).toEqual([]);
      expect(Object.fromEntries(Object.entries(runtime.resolved).map(([id, p]) => [id, p.package]))).toEqual(
        Object.fromEntries(ROWS.map((r) => [r.opId, r.pkg])),
      );
      // Last write wins the selection.
      expect(runtime.encoded.model).toEqual({ providerID: "custom", model: CUSTOM_MODEL });
    });
  });

  test("upgrade: stale legacy V1 `provider.<opId>` from older Aesir builds is replaced, user providers kept", async () => {
    await withTempDir(async (dir) => {
      const ocDir = path.join(dir, "opencode");
      const configPath = path.join(ocDir, "opencode.json");
      await syncToOpenCodeAuth(configFor(ROWS.find((r) => r.aesirId === "anthropic")!), { configDir: ocDir });
      const seeded = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
      await Bun.write(
        configPath,
        JSON.stringify({
          ...seeded,
          theme: "user-theme",
          provider: {
            // What pre-fix Aesir wrote (V1): resolves to generic openai-compatible.
            meta_ember: { npm: "@ai-sdk/openai-compatible", canonical: "meta", options: { baseURL: "https://api.meta.ai/v1" } },
            // A user-owned legacy provider that must survive untouched.
            ollama: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://localhost:11434/v1" } },
          },
        }),
      );

      await syncToOpenCodeAuth(configFor(ROWS.find((r) => r.aesirId === "meta_ember")!), { configDir: ocDir });
      const written = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
      expect(Object.keys(written.provider as Record<string, unknown>)).toEqual(["ollama"]);
      expect(written.theme).toBe("user-theme");

      const runtime = resolveRuntime(written);
      expect(runtime.diagnostics.filter((d) => d.kind === "conflict")).toEqual([]);
      expect(runtime.resolved.meta_ember!.package).toBe("@opencode/ai/providers/meta/chat");
      expect(runtime.resolved.anthropic!.package).toBe("@opencode/ai/providers/anthropic");
      expect(runtime.resolved.ollama!.package).toBe("@opencode/ai/providers/openai-compatible");
    });
  });
});
