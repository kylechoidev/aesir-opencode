// Aesir curated provider registry.
//
// POLICY (owner directive): Meta AI Ember 1.1 (`meta_ember`) has ZERO
// restrictions in Aesir — no promo cutoff date, no auto-stop timer, no
// warning modal / nag wall. The user's own spend cap lives in Meta Billing.
// Users may freely switch between any provider/model at any time.

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as nodePath from "node:path";

export const REDACTED = "[REDACTED]";

export type AuthKind = "bearer" | "x-api-key" | "x-goog-api-key";

export interface AesirProviderPreset {
  /** Aesir provider id (keyed memory in config: per-provider key/model). */
  id: string;
  name: string;
  company: string;
  /** Provider id used in OpenCode runtime config / auth payloads. */
  opencodeProviderId: string;
  canonicalProviderId: string | null;
  baseURL: string;
  defaultModel: string | null;
  /** Curated model suggestions (live catalogs may offer more). */
  models: string[];
  modelNames: Record<string, string>;
  npm: string;
  package: string;
  envVars: string[];
  authKind: AuthKind;
  authHeader: string;
  protocol: string;
  // Restriction fields: intentionally empty/null/false for every curated
  // provider, and contractually so for `meta_ember`.
  promotion: null;
  restrictions: string[];
  cutoffDate: null;
  autoStop: boolean;
  warningModal: boolean;
  spendCap: string | null;
  customBaseUrlEditable: boolean;
  freeTextModel: boolean;
}

function preset(p: Omit<AesirProviderPreset, "promotion" | "restrictions" | "cutoffDate" | "autoStop" | "warningModal"> & Partial<Pick<AesirProviderPreset, "promotion" | "restrictions" | "cutoffDate" | "autoStop" | "warningModal">>): AesirProviderPreset {
  return {
    promotion: null,
    restrictions: [],
    cutoffDate: null,
    autoStop: false,
    warningModal: false,
    ...p,
  };
}

/** Neutral curated order (owner directive): NO provider is pre-selected by
 * default — fresh configs start with providerId "" and the UI shows a
 * "Choose an AI provider…" placeholder. meta_ember stays in the list with
 * ZERO restrictions, just not promoted. Custom LAST. */
export const AESIR_PROVIDERS: readonly AesirProviderPreset[] = [
  preset({
    id: "openrouter",
    name: "OpenRouter",
    company: "OpenRouter",
    opencodeProviderId: "openrouter",
    canonicalProviderId: null,
    baseURL: "https://openrouter.ai/api/v1",
    defaultModel: "meta/muse-ember-1.1:free",
    models: ["meta/muse-ember-1.1:free", "openrouter/auto"],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/openrouter",
    envVars: ["OPENROUTER_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "opencode_go",
    name: "OpenCode Go",
    company: "OpenCode",
    opencodeProviderId: "opencode-go",
    canonicalProviderId: null,
    baseURL: "https://opencode.ai/inference/go/v1",
    defaultModel: "muse-ember-1.1-free",
    models: ["muse-ember-1.1-free"],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/openai-compatible",
    envVars: ["OPENCODE_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "gemini",
    name: "Google Gemini",
    company: "Google",
    opencodeProviderId: "google",
    canonicalProviderId: null,
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-3.8-flash"],
    modelNames: {},
    npm: "@ai-sdk/google",
    package: "@opencode/ai/providers/google",
    envVars: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
    authKind: "x-goog-api-key",
    authHeader: "x-goog-api-key",
    protocol: "google-gemini",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "anthropic",
    name: "Anthropic Claude",
    company: "Anthropic",
    opencodeProviderId: "anthropic",
    canonicalProviderId: null,
    baseURL: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    modelNames: {},
    npm: "@ai-sdk/anthropic",
    package: "@opencode/ai/providers/anthropic",
    envVars: ["ANTHROPIC_API_KEY"],
    authKind: "x-api-key",
    authHeader: "x-api-key",
    protocol: "anthropic-messages",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "openai",
    name: "OpenAI",
    company: "OpenAI",
    opencodeProviderId: "openai",
    canonicalProviderId: null,
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini"],
    modelNames: {},
    npm: "@ai-sdk/openai",
    package: "@opencode/ai/providers/openai",
    envVars: ["OPENAI_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "deepseek",
    name: "DeepSeek",
    company: "DeepSeek",
    opencodeProviderId: "deepseek",
    canonicalProviderId: null,
    baseURL: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/deepseek",
    envVars: ["DEEPSEEK_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "meta_ember",
    name: "Meta AI — Ember 1.1",
    company: "Meta",
    opencodeProviderId: "meta_ember",
    canonicalProviderId: "meta",
    baseURL: "https://api.meta.ai/v1",
    defaultModel: "muse-ember-1.1",
    models: ["muse-ember-1.1"],
    modelNames: { "muse-ember-1.1": "Muse Ember 1.1" },
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/meta/chat",
    envVars: ["META_API_KEY", "META_MODEL_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    // Zero cutoff / zero warning / no local spend cap, by policy — the
    // user's own spend cap lives in Meta Billing, not in Aesir.
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "custom",
    name: "Custom (OpenAI-compatible)",
    company: "Custom",
    opencodeProviderId: "custom",
    canonicalProviderId: null,
    baseURL: "",
    defaultModel: null,
    models: [],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/openai-compatible",
    envVars: [],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: true,
    freeTextModel: true,
  }),
];

/**
 * Neutral default (owner directive): NO provider is pre-selected. Fresh
 * configs carry `providerId: ""` and the UI shows a placeholder until the
 * user chooses. This constant is kept for callers that need a stable
 * "no selection" sentinel — it deliberately does NOT alias any curated
 * provider (in particular NOT meta_ember). There is intentionally no
 * `DEFAULT_PROVIDER` preset export: any such alias would silently
 * pre-select a provider and defeat the neutral default.
 */
export const DEFAULT_PROVIDER_ID = "";

const PROVIDER_ALIASES: Record<string, string> = {
  meta_ember: "meta_ember",
  "meta-ember": "meta_ember",
  metaember: "meta_ember",
  meta: "meta_ember",
  metai: "meta_ember",
  "meta-ai": "meta_ember",
  meta_ai: "meta_ember",
  ember: "meta_ember",
  opencode_go: "opencode_go",
  "opencode-go": "opencode_go",
  opencodego: "opencode_go",
  go: "opencode_go",
  openrouter: "openrouter",
  gemini: "gemini",
  google: "gemini",
  "google-gemini": "gemini",
  anthropic: "anthropic",
  claude: "anthropic",
  openai: "openai",
  gpt: "openai",
  deepseek: "deepseek",
  custom: "custom",
  "custom-openai": "custom",
  "openai-compatible": "custom",
  openai_compatible: "custom",
};

/** Look up a curated preset by Aesir id or common alias. */
export function getAesirProvider(providerId: string): AesirProviderPreset | undefined {
  const key = providerId.trim().toLowerCase();
  const canonical = PROVIDER_ALIASES[key] ?? key;
  return AESIR_PROVIDERS.find((p) => p.id === canonical);
}

export interface ProviderSelection {
  providerId?: string;
  provider_id?: string;
  id?: string;
  model?: string;
  model_id?: string;
  modelID?: string;
  modelId?: string;
  customBaseURL?: string;
  customBaseUrl?: string;
  baseURL?: string;
  base_url?: string;
  apiKey?: string;
  api_key?: string;
  /** Optional reasoning effort level (e.g. "low" | "medium" | "high" | "max"). */
  reasoningEffort?: string | null;
  reasoning_effort?: string | null;
  [key: string]: unknown;
}

export interface ResolvedSelection {
  preset: AesirProviderPreset;
  providerId: string;
  opencodeProviderId: string;
  model: string;
  baseURL: string;
  apiKey?: string;
  reasoningEffort?: string;
}

const REASONING_EFFORT_PATTERN = /^[a-z0-9_-]{1,24}$/;

/**
 * Resolve optional reasoning effort from selection or `AESIR_REASONING_EFFORT`.
 * Explicit `null` or `""` disables the env fallback.
 */
export function resolveReasoningEffort(
  selection: ProviderSelection = {},
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const hasExplicit = "reasoningEffort" in selection || "reasoning_effort" in selection;
  const raw = hasExplicit
    ? (selection.reasoningEffort ?? selection.reasoning_effort)
    : env.AESIR_REASONING_EFFORT;
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !REASONING_EFFORT_PATTERN.test(normalized)) return undefined;
  return normalized;
}

/**
 * Protocol-appropriate model settings overlay for `reasoningEffort` in OpenCode's
 * native v2 provider config (`providers.<id>.models.<model>.settings`).
 */
export function buildReasoningEffortSettings(
  pkg: string,
  reasoningEffort: string,
): Record<string, unknown> {
  if (pkg === "@opencode/ai/providers/openrouter") {
    return { reasoning: { effort: reasoningEffort } };
  }
  if (pkg === "@opencode/ai/providers/google") {
    return { thinkingLevel: reasoningEffort };
  }
  if (pkg === "@opencode/ai/providers/anthropic") {
    return { effort: reasoningEffort };
  }
  // OpenAI-compatible (custom, opencode_go, freeai, cheaperinference, genmagic,
  // kilo), meta/chat, openai, deepseek -> OpenAIChat lowers to `reasoning_effort`.
  return { reasoningEffort };
}

const PROVIDER_ID_PATTERN = /^[^\/#:]+$/;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function validateBaseURL(raw: string, providerId: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid base URL for provider "${providerId}": ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Base URL for provider "${providerId}" must be http(s): ${raw}`);
  }
  if (url.username || url.password) {
    throw new Error(
      `Base URL for provider "${providerId}" must not embed credentials (URL userinfo is not allowed)`,
    );
  }
  return raw.replace(/\/+$/, "");
}

function synthesizeCustomPreset(id: string, baseURL: string): AesirProviderPreset {
  return preset({
    id,
    name: "Custom (OpenAI-compatible)",
    company: "Custom",
    opencodeProviderId: id,
    canonicalProviderId: null,
    baseURL,
    defaultModel: null,
    models: [],
    modelNames: {},
    npm: OPENAI_COMPATIBLE_NPM,
    package: OPENAI_COMPATIBLE_PACKAGE,
    envVars: [],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: true,
    freeTextModel: true,
  });
}

/**
 * Resolve any selection shape (camelCase or snake_case) to a concrete
 * preset + model + baseURL.
 *
 * NEUTRAL DEFAULT (owner directive): an empty/missing provider id does NOT
 * silently fall back to any provider (in particular NOT meta_ember). With
 * no provider and no custom base URL it throws a clear "choose a provider"
 * error. Existing saved configs that name a provider resolve exactly as
 * before. A model is only required when a provider was actually chosen
 * (or a custom endpoint given); the no-provider path never demands one.
 * Throws on unknown provider (without a custom base URL), missing custom
 * model/baseURL, or an invalid base URL.
 */
export function resolveProviderSelection(selection: ProviderSelection = {}): ResolvedSelection {
  const rawProviderId = str(selection.providerId) ?? str(selection.provider_id) ?? str(selection.id);
  const customBaseURL =
    str(selection.customBaseURL) ?? str(selection.customBaseUrl) ?? str(selection.baseURL) ?? str(selection.base_url);

  if (!rawProviderId) {
    if (!customBaseURL) {
      const known = AESIR_PROVIDERS.map((p) => p.id).join(", ");
      throw new Error(
        `No provider selected — choose an AI provider first. Known providers: ${known}`,
      );
    }
    // Custom endpoint without an explicit id: treat as the curated custom provider.
    const customPreset = getAesirProvider("custom")!;
    const model =
      str(selection.model) ??
      str(selection.model_id) ??
      str(selection.modelID) ??
      str(selection.modelId) ??
      customPreset.defaultModel ??
      undefined;
    if (!model) {
      throw new Error(`Provider "${customPreset.id}" requires a model (no default model configured)`);
    }
    const baseURLO = validateBaseURL(customBaseURL, customPreset.id);
    const apiKeyO = str(selection.apiKey) ?? str(selection.api_key);
    const reasoningEffortO = resolveReasoningEffort(selection);
    return {
      preset: customPreset,
      providerId: customPreset.id,
      opencodeProviderId: customPreset.opencodeProviderId,
      model,
      baseURL: baseURLO,
      ...(apiKeyO ? { apiKey: apiKeyO } : {}),
      ...(reasoningEffortO ? { reasoningEffort: reasoningEffortO } : {}),
    };
  }
  if (!PROVIDER_ID_PATTERN.test(rawProviderId)) {
    throw new Error(`Invalid provider id: ${rawProviderId}`);
  }

  let preset = getAesirProvider(rawProviderId);
  if (!preset) {
    if (!customBaseURL) {
      const known = AESIR_PROVIDERS.map((p) => p.id).join(", ");
      throw new Error(`Unknown provider "${rawProviderId}". Known providers: ${known}`);
    }
    const slug = rawProviderId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!slug) throw new Error(`Invalid provider id: ${rawProviderId}`);
    preset = synthesizeCustomPreset(slug, validateBaseURL(customBaseURL, slug));
  }

  const model =
    str(selection.model) ??
    str(selection.model_id) ??
    str(selection.modelID) ??
    str(selection.modelId) ??
    preset.defaultModel ??
    undefined;
  if (!model) {
    throw new Error(`Provider "${preset.id}" requires a model (no default model configured)`);
  }

  const baseURL = validateBaseURL(customBaseURL ?? preset.baseURL, preset.id);
  const apiKey = str(selection.apiKey) ?? str(selection.api_key);
  const reasoningEffort = resolveReasoningEffort(selection);

  return {
    preset,
    providerId: preset.id,
    opencodeProviderId: preset.opencodeProviderId,
    model,
    baseURL,
    ...(apiKey ? { apiKey } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/** OpenCode's built-in OpenAI-compatible runtime package (the only package a
 * remote-catalog-only provider may use, see `validateCatalogProvider`). */
export const OPENAI_COMPATIBLE_PACKAGE = "@opencode/ai/providers/openai-compatible";
/** AI SDK npm name paired with `OPENAI_COMPATIBLE_PACKAGE` (display/legacy only). */
export const OPENAI_COMPATIBLE_NPM = "@ai-sdk/openai-compatible";

/**
 * One entry of OpenCode's native (v2) `providers` config map
 * (`@opencode/schema/config/provider` `Info`). Unlike the legacy V1
 * `provider` shape — whose migrator derives the runtime package from `npm`
 * only and silently drops `package`/`canonical` — the native shape carries
 * the exact runtime package and canonical identity through normalization.
 */
export interface OpenCodeModelLimit {
  context?: number;
  input?: number;
  output?: number;
}

/**
 * Infer real context/output token limits for well-known long-context models
 * configured through non-catalog `custom` OpenAI-compatible gateways (e.g.
 * Kilo, GenMagic, FreeAI, CheaperInference). Without an explicit `limit`,
 * OpenCode core falls back to `Model.Info.default` (`context: 200_000,
 * output: 32_000`), prematurely compacting sessions and truncating high-effort
 * reasoning turns on 1M/4M-context models.
 */
export function inferKnownModelLimit(modelId: string): OpenCodeModelLimit | undefined {
  const m = modelId.trim().toLowerCase();
  if (!m) return undefined;
  if (/(?:^|\/)muse-ember(?:[-:]|$)/.test(m)) {
    return { context: 1_048_576, output: 524_288 };
  }
  if (/(?:^|\/)subq-savant(?:[-:]|$)/.test(m)) {
    return { context: 4_194_304, output: 4_194_304 };
  }
  return undefined;
}

export interface OpenCodeNativeModelBlock {
  name: string;
  limit?: OpenCodeModelLimit;
  settings?: Record<string, unknown>;
}

export interface OpenCodeNativeProviderBlock {
  name: string;
  /** Exact native runtime package, e.g. `@opencode/ai/providers/meta/chat`. */
  package: string;
  /** Catalog provider this one inherits models/identity from (e.g. `meta`). */
  canonical?: string;
  env?: string[];
  settings: { baseURL: string; provider?: string };
  models: Record<string, OpenCodeNativeModelBlock>;
}

export interface OpenCodeProviderConfig {
  providerId: string;
  opencodeProviderId: string;
  model: string;
  /** OpenCode slash form, e.g. "meta_ember/muse-ember-1.1". */
  modelRef: string;
  defaultModel: string;
  /** Aesir coordinator colon form, e.g. "meta_ember:muse-ember-1.1". */
  coordinatorRef: string;
  /** Native v2 provider block keyed by opencodeProviderId (`providers` in opencode.json). */
  providers: Record<string, OpenCodeNativeProviderBlock>;
  /** Ready to merge into opencode.json: native `{ providers, model: {providerID, model} }`. */
  opencodeConfig: {
    providers: Record<string, OpenCodeNativeProviderBlock>;
    model: { providerID: string; model: string };
  };
  /** auth.json payload; empty when no key was supplied. */
  auth: Record<string, { type: "api"; key: string }>;
}

/**
 * Build the exact OpenCode runtime provider config/auth payload for any
 * selected provider/model/customBaseURL, in OpenCode's NATIVE v2 config
 * shape so `package` and `canonical` survive `ConfigNormalize.normalize`
 * and `AISDKNative.rewrite` (the V1 `provider`/`npm` shape resolves
 * `openrouter` and `meta_ember` to the generic OpenAI-compatible package).
 * The API key (when supplied) goes in `auth`, never inside the provider
 * block — credentials reach the runtime via `POST /api/credential`, keyed by
 * `integrationID === opencodeProviderId` (the providers map key).
 */
export function buildOpenCodeProviderConfig(selection: ProviderSelection = {}): OpenCodeProviderConfig {
  const resolved = resolveProviderSelection(selection);
  const preset = resolved.preset;
  const modelRef = `${resolved.opencodeProviderId}/${resolved.model}`;
  const block: OpenCodeNativeProviderBlock = {
    name: preset.name,
    package: preset.package,
    ...(preset.canonicalProviderId ? { canonical: preset.canonicalProviderId } : {}),
    ...(preset.envVars.length > 0 ? { env: [...preset.envVars] } : {}),
    // The generic compatible package reports itself as `openai-compatible`
    // unless told which provider it serves (core injects the same identity
    // when it rewrites a legacy `aisdk:` specifier).
    settings: {
      baseURL: resolved.baseURL,
      ...(preset.package === OPENAI_COMPATIBLE_PACKAGE ? { provider: resolved.opencodeProviderId } : {}),
    },
    models: {
      [resolved.model]: {
        name: preset.modelNames[resolved.model] ?? resolved.model,
        ...(preset.customBaseUrlEditable && inferKnownModelLimit(resolved.model)
          ? { limit: inferKnownModelLimit(resolved.model) }
          : {}),
        ...(resolved.reasoningEffort
          ? { settings: buildReasoningEffortSettings(preset.package, resolved.reasoningEffort) }
          : {}),
      },
    },
  };

  const providers = { [resolved.opencodeProviderId]: block };
  return {
    providerId: resolved.providerId,
    opencodeProviderId: resolved.opencodeProviderId,
    model: resolved.model,
    modelRef,
    defaultModel: modelRef,
    coordinatorRef: `${resolved.providerId}:${resolved.model}`,
    providers,
    opencodeConfig: { providers, model: { providerID: resolved.opencodeProviderId, model: resolved.model } },
    auth: resolved.apiKey
      ? { [resolved.opencodeProviderId]: { type: "api" as const, key: resolved.apiKey } }
      : {},
  };
}

/**
 * Scrub secret material from arbitrary text (errors, logs, upstream bodies):
 * Bearer tokens, `LLM_…`, `oc_sk_…`, `sk-ant-…`, `sk-or-v1-…`, other `sk-…`,
 * Google `AIza…` keys, `ak_…` keys, GitHub token shapes, URL userinfo, and
 * `apiKey=`/`authToken:`/`token=`/`x-aesir-token:` style values. This is the
 * shared pattern set: `coord_client` and `routes` scrubbing delegate here so
 * every layer redacts the same shapes (SECRET-01).
 */
export function redactSecret(text: string): string {
  if (!text) return text;
  let out = text;
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-~+/=]{4,}/gi, `Bearer ${REDACTED}`);
  out = out.replace(/Basic\s+[A-Za-z0-9._\-~+/=]{4,}/gi, `Basic ${REDACTED}`);
  out = out.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/g, `$1${REDACTED}@`);
  out = out.replace(/LLM_[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/oc_sk_[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/sk-ant-[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/sk-or-v1-[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/AIza[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/\bak_[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{8,}/g, REDACTED);
  out = out.replace(/sk-[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(
    /(api[_-]?key|apikey|auth[_-]?token|access[_-]?token|x-api-key|x-goog-api-key|token|x-aesir-token|x-aesir-launcher-token)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_m, name: string) => `${name}=${REDACTED}`,
  );
  return out;
}

/** Last-4 masked hint for display; never reveals more than 4 chars. */
export function maskSecretHint(secret: string | null | undefined): string | null {
  if (!secret) return null;
  const trimmed = secret.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Tier 1 + Tier 2: live / remote-updatable model catalog
// ---------------------------------------------------------------------------

/** Source tag for a model list: live endpoint, remote catalog, or bundled. */
export type ProviderModelSource = "live" | "remote" | "bundled";

/** Default coordinator origin for the remote catalog (mirrors coord_client). */
export const DEFAULT_COORDINATOR_BASE_URL = "https://nwn2.dnd35tools.top";

/** Remote catalog file name served by the coordinator. */
export const PROVIDERS_CATALOG_FILENAME = "aesir-providers.json";

/** On-disk cache file (inside the Aesir data dir) for the remote catalog. */
export const PROVIDERS_CACHE_FILENAME = "providers-cache.json";

/** Remote catalog cache TTL: 1 hour. */
export const PROVIDERS_CACHE_TTL_MS = 60 * 60 * 1000;

/** Remote catalog fetch timeout (spec: 4s). */
export const PROVIDERS_CATALOG_TIMEOUT_MS = 4_000;

export interface ProvidersCatalogOptions {
  /** Aesir data dir holding `providers-cache.json` (required for caching). */
  dataDir?: string;
  /** Coordinator origin; defaults to the bundled coordinator origin. */
  coordinatorBaseUrl?: string;
  /** Injectable fetch (tests); defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Bypass a fresh cache and refetch the remote catalog. */
  forceRefresh?: boolean;
  /** Cache TTL override (ms). */
  ttlMs?: number;
  /** Fetch timeout override (ms). */
  timeoutMs?: number;
  /** Clock override (tests). */
  now?: number;
  signal?: AbortSignal;
}

export interface ProvidersCatalogResult {
  providers: AesirProviderPreset[];
  source: "remote" | "cache" | "bundled";
  /** Epoch ms the catalog was fetched/cached (remote/cache only). */
  cachedAt?: number;
  /** Scrubbed, human-readable note on any fallback (never throws). */
  note?: string;
}

const CATALOG_ID_PATTERN = /^[a-z0-9_-]+$/i;
const CATALOG_MAX_PROVIDERS = 64;
const CATALOG_MAX_MODELS_PER_PROVIDER = 512;
const CATALOG_MAX_RESPONSE_BYTES = 1024 * 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function catalogString(value: unknown, max = 512): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > max) return undefined;
  return trimmed;
}

function catalogParseBaseURL(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  return raw.replace(/\/+$/, "");
}

function catalogCleanModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    let id: string | undefined;
    if (typeof entry === "string") id = entry.trim() || undefined;
    else if (isPlainRecord(entry)) id = catalogString(entry.id ?? entry.model_id ?? entry.name, 256);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= CATALOG_MAX_MODELS_PER_PROVIDER) break;
  }
  return out;
}

/**
 * Strictly validate one remote-catalog provider entry. Returns undefined for
 * anything malformed or untrusted (the entry is then skipped — never thrown).
 *
 * TRUST BOUNDARY: the remote catalog is data, never code. The runtime
 * package (`package`/`npm`) is loaded and executed by core, the
 * `opencodeProviderId` is the credential `integrationID`, and `env` names
 * environment variables core reads as the provider key — so none of those
 * may be chosen by the remote file:
 *
 * - Bundled ids: `npm`, `package`, `canonicalProviderId`,
 *   `opencodeProviderId`, `envVars`, `authKind`/`authHeader`/`protocol` and
 *   the `baseURL` origin are ALWAYS the bundled values. The remote may only
 *   update `models`, `defaultModel`, `modelNames`, `name`/`company` labels,
 *   and the `baseURL` path under the pinned origin (`custom` keeps its empty
 *   bundled base — the user supplies it).
 * - New ids: only OpenCode's built-in OpenAI-compatible package is allowed;
 *   any other `npm`/`package` value (arbitrary npm names, scoped packages,
 *   `file://` URLs, …) rejects the entry. The id must not shadow a bundled
 *   id, alias, or `opencodeProviderId` (credential hijack), its
 *   `opencodeProviderId` is the id itself, it has no canonical/env vars, and
 *   it needs an https base URL.
 */
function validateCatalogProvider(
  entry: unknown,
  bundledById: Map<string, AesirProviderPreset>,
): AesirProviderPreset | undefined {
  if (!isPlainRecord(entry)) return undefined;
  const idRaw = catalogString(entry.id, 64);
  if (!idRaw || !CATALOG_ID_PATTERN.test(idRaw)) return undefined;
  const id = idRaw.toLowerCase();
  const bundled = bundledById.get(id);
  const models = catalogCleanModels(entry.models);
  const modelNames = catalogModelNames(entry, bundled);
  const name = catalogString(entry.name, 128) ?? bundled?.name ?? id;
  const company = catalogString(entry.company, 128) ?? bundled?.company ?? name;
  const defaultModelRaw = catalogString(entry.default_model ?? entry.defaultModel, 256);
  const defaultModel =
    defaultModelRaw !== undefined && (models.length === 0 || models.includes(defaultModelRaw))
      ? defaultModelRaw
      : (bundled?.defaultModel ?? models[0] ?? null);
  const remoteBaseRaw = catalogString(entry.base_url ?? entry.baseURL ?? entry.baseUrl, 512);

  if (bundled) {
    return {
      ...bundled,
      name,
      company,
      baseURL: pinnedCatalogBaseURL(remoteBaseRaw, bundled.baseURL),
      defaultModel,
      models: models.length > 0 ? models : [...bundled.models],
      modelNames,
      envVars: [...bundled.envVars],
      // Restriction fields stay exactly as bundled (contractually empty) —
      // a remote catalog can never introduce promo/cutoff/auto-stop fields.
      restrictions: [...bundled.restrictions],
    };
  }

  if (!isAllowedNewCatalogProvider(id, entry)) return undefined;
  const baseURL = remoteBaseRaw === undefined ? undefined : catalogParseBaseURL(remoteBaseRaw);
  if (baseURL === undefined || new URL(baseURL).protocol !== "https:") return undefined;
  return preset({
    id,
    name,
    company,
    opencodeProviderId: id,
    canonicalProviderId: null,
    baseURL,
    defaultModel,
    models,
    modelNames,
    npm: OPENAI_COMPATIBLE_NPM,
    package: OPENAI_COMPATIBLE_PACKAGE,
    envVars: [],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  });
}

/** Remote `baseURL` is honored only when it keeps the bundled origin
 * (scheme + host + port); otherwise — or for an empty bundled base such as
 * `custom` — the bundled value stands. */
function pinnedCatalogBaseURL(remoteBaseRaw: string | undefined, bundledBase: string): string {
  if (remoteBaseRaw === undefined || bundledBase === "") return bundledBase;
  const parsed = catalogParseBaseURL(remoteBaseRaw);
  if (parsed === undefined) return bundledBase;
  return new URL(parsed).origin === new URL(bundledBase).origin ? parsed : bundledBase;
}

/** Ids a remote-only provider may never take: every bundled id, alias, and
 * `opencodeProviderId` (taking one would capture that provider's credential). */
const RESERVED_CATALOG_IDS: ReadonlySet<string> = new Set([
  ...Object.keys(PROVIDER_ALIASES),
  ...AESIR_PROVIDERS.flatMap((p) => [p.id, p.opencodeProviderId.toLowerCase()]),
]);

/** A brand-new remote provider may only name the built-in OpenAI-compatible
 * package (or omit it), and may not take over a reserved id. Any other
 * code-loading value rejects the whole entry rather than being coerced. */
function isAllowedNewCatalogProvider(id: string, entry: Record<string, unknown>): boolean {
  if (RESERVED_CATALOG_IDS.has(id)) return false;
  const allowed = (value: unknown, expected: string) => value === undefined || value === expected;
  return (
    allowed(entry.npm, OPENAI_COMPATIBLE_NPM) &&
    allowed(entry.package, OPENAI_COMPATIBLE_PACKAGE) &&
    allowed(entry.opencode_provider_id ?? entry.opencodeProviderId, id) &&
    (entry.canonical_provider_id ?? entry.canonicalProviderId ?? null) === null
  );
}

function catalogModelNames(entry: Record<string, unknown>, bundled: AesirProviderPreset | undefined): Record<string, string> {
  const raw = isPlainRecord(entry.model_names) ? entry.model_names : isPlainRecord(entry.modelNames) ? entry.modelNames : {};
  const remote = Object.entries(raw).flatMap(([k, v]): [string, string][] =>
    typeof v === "string" && v.trim() !== "" && v.length <= 128 && k.length <= 256 ? [[k, v.trim()]] : [],
  );
  return { ...bundled?.modelNames, ...Object.fromEntries(remote) };
}

/**
 * Validate a remote catalog payload (`{ providers: [...] }` or a bare
 * array). Returns undefined when the shape is unusable (caller falls back
 * silently to cache/bundled). Valid entries merge over the bundled
 * registry: matching ids update models/defaultModel/baseURL, unknown valid
 * ids are appended as new curated providers, bundled-only ids are kept.
 */
export function validateProvidersCatalog(
  payload: unknown,
): { providers: AesirProviderPreset[]; validCount: number } | undefined {
  const list = Array.isArray(payload)
    ? payload
    : isPlainRecord(payload) && Array.isArray(payload.providers)
      ? (payload.providers as unknown[])
      : undefined;
  if (!list || list.length === 0 || list.length > CATALOG_MAX_PROVIDERS) return undefined;
  const bundledById = new Map(AESIR_PROVIDERS.map((p) => [p.id, p] as const));
  const validated: AesirProviderPreset[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const clean = validateCatalogProvider(entry, bundledById);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    validated.push(clean);
  }
  if (validated.length === 0) return undefined;
  const byId = new Map(validated.map((p) => [p.id, p] as const));
  const merged: AesirProviderPreset[] = [];
  for (const bundled of AESIR_PROVIDERS) {
    merged.push(byId.get(bundled.id) ?? bundled);
    byId.delete(bundled.id);
  }
  for (const extra of validated) {
    if (byId.has(extra.id)) merged.push(extra);
  }
  return { providers: merged, validCount: validated.length };
}

interface ProvidersCacheFile {
  fetchedAt: number;
  origin: string;
  payload: unknown;
}

async function writeProvidersCache(dataDir: string, cache: ProvidersCacheFile): Promise<void> {
  const filePath = nodePath.join(dataDir, PROVIDERS_CACHE_FILENAME);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(cache, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") await chmod(tmp, 0o600).catch(() => undefined);
  await rename(tmp, filePath);
  if (process.platform !== "win32") await chmod(filePath, 0o600).catch(() => undefined);
}

async function readProvidersCache(dataDir: string): Promise<ProvidersCacheFile | undefined> {
  try {
    const text = await readFile(nodePath.join(dataDir, PROVIDERS_CACHE_FILENAME), "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!isPlainRecord(parsed)) return undefined;
    const fetchedAt = typeof parsed.fetchedAt === "number" && Number.isFinite(parsed.fetchedAt) ? parsed.fetchedAt : undefined;
    const payload = parsed.payload;
    if (fetchedAt === undefined || payload === undefined) return undefined;
    const origin = typeof parsed.origin === "string" ? parsed.origin : "";
    return { fetchedAt, origin, payload };
  } catch {
    return undefined;
  }
}

function catalogOrigin(coordinatorBaseUrl?: string): string | undefined {
  const raw = coordinatorBaseUrl?.trim() ? coordinatorBaseUrl.trim() : DEFAULT_COORDINATOR_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  return `${url.protocol}//${url.host}`;
}

/**
 * Tier 1 — Remote Project Aesir Provider Catalog.
 *
 * Fetches the OPTIONAL `GET ${coordinatorBaseUrl}/aesir-providers.json`
 * (4s timeout), strictly validates it, merges it over the bundled registry
 * (models / defaultModel / baseURL / new curated providers), and caches the
 * payload to `<dataDir>/providers-cache.json` (1-hour TTL). On 404, network
 * error, oversized body, or invalid schema it falls back CLEANLY — fresh
 * cache first, then the bundled registry — with zero errors (never throws).
 */
export async function loadProvidersCatalog(options: ProvidersCatalogOptions = {}): Promise<ProvidersCatalogResult> {
  const bundled = [...AESIR_PROVIDERS];
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? PROVIDERS_CACHE_TTL_MS;
  const dataDir = options.dataDir?.trim() ? options.dataDir : undefined;
  const origin = catalogOrigin(options.coordinatorBaseUrl);
  if (!origin || !dataDir) {
    return { providers: bundled, source: "bundled", note: "remote catalog unavailable" };
  }

  const cache = await readProvidersCache(dataDir).catch(() => undefined);
  if (cache && !options.forceRefresh && now - cache.fetchedAt < ttlMs && cache.origin === origin) {
    const validated = validateProvidersCatalog(cache.payload);
    if (validated) {
      return { providers: validated.providers, source: "cache", cachedAt: cache.fetchedAt };
    }
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? PROVIDERS_CATALOG_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal ?? controller.signal;
  try {
    const res = await fetchFn(`${origin}/${PROVIDERS_CATALOG_FILENAME}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    });
    const ok = typeof res.ok === "boolean" ? res.ok : res.status >= 200 && res.status < 300;
    if (!ok) throw new Error(`catalog HTTP ${res.status}`);
    const text = typeof res.text === "function" ? await res.text() : "";
    if (text.length > CATALOG_MAX_RESPONSE_BYTES) throw new Error("catalog too large");
    const payload: unknown = JSON.parse(text);
    const validated = validateProvidersCatalog(payload);
    if (!validated) throw new Error("catalog schema invalid");
    await writeProvidersCache(dataDir, { fetchedAt: now, origin, payload }).catch(() => undefined);
    return { providers: validated.providers, source: "remote", cachedAt: now };
  } catch (err) {
    const note = scrub(err instanceof Error ? err.message : String(err));
    if (cache && cache.origin === origin) {
      const validated = validateProvidersCatalog(cache.payload);
      if (validated) {
        return { providers: validated.providers, source: "cache", cachedAt: cache.fetchedAt, note };
      }
    }
    return { providers: bundled, source: "bundled", note };
  } finally {
    clearTimeout(timer);
  }
}

export interface LiveProviderModelsOptions {
  fetchImpl?: typeof fetch;
  /** Alias accepted for symmetry with testProviderConnection. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LiveProviderModelsResult {
  ok: boolean;
  providerId: string;
  models: string[];
  source: ProviderModelSource;
  count: number;
  status?: number;
  errorCode?: string;
  message: string;
}

function dedupeModelIds(ids: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Parse a `/models` response body into model ids for the given preset:
 * - OpenAI-compatible + Anthropic: `data[].id`
 * - Google Gemini: `models[].name` (strip `models/` prefix; when
 *   `supportedGenerationMethods` is present keep only entries listing
 *   `generateContent`).
 * Returns undefined when the body is not JSON / has no usable ids.
 */
export function tryParseLiveModels(bodyText: string, preset: AesirProviderPreset): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) return undefined;
  if (preset.id === "gemini" || preset.protocol === "google-gemini") {
    const arr = Array.isArray(parsed.models) ? (parsed.models as unknown[]) : undefined;
    if (!arr) return undefined;
    const ids: string[] = [];
    for (const entry of arr) {
      if (!isPlainRecord(entry)) continue;
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      if (!name) continue;
      const methods = entry.supportedGenerationMethods;
      if (Array.isArray(methods) && methods.length > 0 && !methods.includes("generateContent")) continue;
      ids.push(name.startsWith("models/") ? name.slice("models/".length) : name);
    }
    return dedupeModelIds(ids);
  }
  const arr = (Array.isArray(parsed.data) ? parsed.data : undefined) as unknown[] | undefined;
  if (!arr) return undefined;
  const ids: string[] = [];
  for (const entry of arr) {
    if (typeof entry === "string" && entry.trim()) ids.push(entry.trim());
    else if (isPlainRecord(entry) && typeof entry.id === "string" && entry.id.trim()) ids.push(entry.id.trim());
  }
  return dedupeModelIds(ids);
}

function liveModelsErrorCode(status: number): { code: string; message: string } {
  if (status === 401) return { code: "auth_failed", message: "Provider rejected the API key (401)." };
  if (status === 402 || status === 403)
    return { code: "billing_or_forbidden", message: `Provider refused the request (${status}); check billing/permissions.` };
  if (status === 404) return { code: "not_found", message: "Models endpoint not found (404)." };
  if (status === 429) return { code: "rate_limited", message: "Rate limited by provider (429)." };
  return { code: "provider_error", message: `Provider returned HTTP ${status}.` };
}

/**
 * Tier 2 — Live Provider `/models` endpoint discovery.
 *
 * `GET <baseURL>/models` with the provider's auth scheme (Bearer for
 * OpenAI-compatible incl. meta_ember/opencode_go/openrouter/openai/
 * deepseek/custom — OpenRouter also answers keyless; `x-goog-api-key` for
 * Gemini; `x-api-key` + `anthropic-version` for Anthropic). Never leaks
 * the key: every error/message is scrubbed and the result carries ids only.
 * On any failure `ok` is false and `models` is empty (callers fall back to
 * the remote/bundled lists).
 */
export async function fetchLiveProviderModels(
  selection: ProviderSelection,
  apiKey?: string,
  options: LiveProviderModelsOptions = {},
): Promise<LiveProviderModelsResult> {
  const fail = (providerId: string, code: string, message: string, status?: number): LiveProviderModelsResult => ({
    ok: false,
    providerId,
    models: [],
    source: "live",
    count: 0,
    ...(status !== undefined ? { status } : {}),
    errorCode: code,
    message: scrub(message, apiKey),
  });

  let resolved: ResolvedSelection;
  try {
    resolved = resolveProviderSelection(selection);
  } catch (err) {
    const attempted = str(selection.providerId) ?? str(selection.provider_id) ?? str(selection.id) ?? "";
    return fail(attempted, "invalid_config", err instanceof Error ? err.message : String(err));
  }
  const { preset } = resolved;
  const keyRaw = apiKey?.trim() || resolved.apiKey || "";
  const isOpenRouter = preset.id === "openrouter";
  if (!keyRaw && !isOpenRouter) {
    return {
      ok: false,
      providerId: preset.id,
      models: [],
      source: "live",
      count: 0,
      errorCode: "missing_api_key",
      message: `No API key available for ${preset.name}. Save a key for this provider first.`,
    };
  }
  const key = keyRaw || undefined;

  const fetchFn = options.fetchImpl ?? options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal ?? controller.signal;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (key) Object.assign(headers, authHeaders(preset, key));
    const res = await fetchFn(`${resolved.baseURL}/models`, { method: "GET", headers, signal });
    const status = res.status;
    const ok = typeof res.ok === "boolean" ? res.ok : status >= 200 && status < 300;
    const text = typeof res.text === "function" ? await res.text().catch(() => "") : "";
    if (!ok) {
      const mapped = liveModelsErrorCode(status);
      const detail = upstreamDetail(text);
      return fail(preset.id, mapped.code, detail ? `${mapped.message} ${detail}` : mapped.message, status);
    }
    const models = tryParseLiveModels(text, preset);
    if (!models) {
      return fail(preset.id, "provider_error", "Provider returned an unrecognised models payload.", status);
    }
    return {
      ok: true,
      providerId: preset.id,
      models,
      source: "live",
      count: models.length,
      status,
      message: "Live models loaded from endpoint.",
    };
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
    return fail(
      preset.id,
      isAbort ? "timeout" : "network_error",
      isAbort
        ? `Connection timed out after ${timeoutMs}ms.`
        : `Network error reaching provider: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function scrub(text: string, apiKey?: string): string {
  let out = redactSecret(text);
  if (apiKey && out.includes(apiKey)) out = out.split(apiKey).join(REDACTED);
  return out;
}

export interface TestConnectionOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  probe?: "models" | "chat";
  signal?: AbortSignal;
}

export interface ProviderConnectionResult {
  ok: boolean;
  providerId: string;
  opencodeProviderId: string;
  model: string | null;
  baseURL: string;
  probeUsed?: "models" | "chat";
  status?: number;
  latencyMs: number;
  modelsSeen?: number;
  /** Discovered model ids when the models probe succeeds (Tier 2). */
  models?: string[];
  errorCode?: string;
  message: string;
}

function authHeaders(preset: AesirProviderPreset, apiKey: string): Record<string, string> {
  switch (preset.authKind) {
    case "x-api-key":
      return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
    case "x-goog-api-key":
      return { "x-goog-api-key": apiKey };
    default:
      return { Authorization: `Bearer ${apiKey}` };
  }
}

function errorCodeForStatus(status: number, probeUsed: "models" | "chat"): { code: string; message: string } {
  if (status === 401) return { code: "auth_failed", message: "Provider rejected the API key (401)." };
  if (status === 402 || status === 403)
    return { code: "billing_or_forbidden", message: `Provider refused the request (${status}); check billing/permissions.` };
  if (status === 404)
    return probeUsed === "chat"
      ? { code: "model_not_found", message: "Model not found at this provider (404)." }
      : { code: "not_found", message: "Probe endpoint not found (404)." };
  if (status === 429) return { code: "rate_limited", message: "Rate limited by provider (429)." };
  return { code: "provider_error", message: `Provider returned HTTP ${status}.` };
}

function upstreamDetail(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const err = parsed.error as Record<string, unknown> | undefined;
    const msg =
      (typeof err?.message === "string" && err.message) ||
      (typeof parsed.message === "string" && parsed.message) ||
      undefined;
    return msg ? msg.slice(0, 160) : undefined;
  } catch {
    return undefined;
  }
}

function countModels(bodyText: string): number | undefined {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const arr = (parsed.data ?? parsed.models) as unknown;
    return Array.isArray(arr) ? arr.length : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fast, zero/minimal-cost auth check against the selected provider endpoint.
 * Default probe is `GET {baseURL}/models` (no completion cost); falls back
 * to a 1-token chat ping ONLY when the models endpoint 404s/405s on an
 * OpenAI-compatible provider. API keys are scrubbed from every error/message.
 */
export async function testProviderConnection(
  selection: ProviderSelection,
  apiKey?: string,
  options: TestConnectionOptions = {},
): Promise<ProviderConnectionResult> {
  const started = Date.now();
  let resolved: ResolvedSelection;
  try {
    resolved = resolveProviderSelection(selection);
  } catch (err) {
    const attempted = str(selection.providerId) ?? str(selection.provider_id) ?? str(selection.id) ?? "";
    return {
      ok: false,
      providerId: attempted,
      opencodeProviderId: attempted,
      model: str(selection.model) ?? str(selection.model_id) ?? null,
      baseURL: "",
      latencyMs: Date.now() - started,
      errorCode: "invalid_config",
      message: scrub(err instanceof Error ? err.message : String(err)),
    };
  }

  const { preset } = resolved;
  const baseResult = {
    providerId: resolved.providerId,
    opencodeProviderId: resolved.opencodeProviderId,
    model: resolved.model,
    baseURL: resolved.baseURL,
  };

  const envKey = preset.envVars.map((name) => process.env[name]).find((v) => v && v.trim() !== "");
  const key = apiKey?.trim() || resolved.apiKey || envKey;
  if (!key) {
    return {
      ...baseResult,
      ok: false,
      latencyMs: Date.now() - started,
      errorCode: "missing_api_key",
      message: `No API key available for ${preset.name}. Save a key for this provider first.`,
    };
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal ?? controller.signal;

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...authHeaders(preset, key),
  };

  async function doFetch(url: string, init: RequestInit): Promise<{ status: number; ok: boolean; text: string }> {
    const res = await fetchFn(url, { ...init, signal, headers: { ...headers, ...(init.headers as object) } });
    const status = res.status;
    const ok = typeof res.ok === "boolean" ? res.ok : status >= 200 && status < 300;
    const text = typeof res.text === "function" ? await res.text().catch(() => "") : "";
    return { status, ok, text };
  }

  try {
    if (options.probe !== "chat") {
      const modelsRes = await doFetch(`${resolved.baseURL}/models`, { method: "GET" });
      if (modelsRes.ok) {
        // Tier 2: surface the discovered ids so the UI can refresh its
        // dropdown immediately (secret-free — ids only).
        const discovered = tryParseLiveModels(modelsRes.text, preset);
        return {
          ...baseResult,
          ok: true,
          probeUsed: "models",
          status: modelsRes.status,
          latencyMs: Date.now() - started,
          modelsSeen: countModels(modelsRes.text) ?? (discovered ? discovered.length : undefined),
          ...(discovered && discovered.length > 0 ? { models: discovered } : {}),
          message: "Connection OK (models probe).",
        };
      }
      const canFallback =
        (modelsRes.status === 404 || modelsRes.status === 405) && preset.protocol === "openai-compatible";
      if (!canFallback) {
        const mapped = errorCodeForStatus(modelsRes.status, "models");
        const detail = upstreamDetail(modelsRes.text);
        return {
          ...baseResult,
          ok: false,
          probeUsed: "models",
          status: modelsRes.status,
          latencyMs: Date.now() - started,
          errorCode: mapped.code,
          message: scrub(detail ? `${mapped.message} ${detail}` : mapped.message, key),
        };
      }
      // Fall through to the chat probe.
    }

    const chatRes = await doFetch(`${resolved.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: resolved.model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
      }),
    });
    if (chatRes.ok) {
      return {
        ...baseResult,
        ok: true,
        probeUsed: "chat",
        status: chatRes.status,
        latencyMs: Date.now() - started,
        message: "Connection OK (chat probe, 1-token ping).",
      };
    }
    const mapped = errorCodeForStatus(chatRes.status, "chat");
    const detail = upstreamDetail(chatRes.text);
    return {
      ...baseResult,
      ok: false,
      probeUsed: "chat",
      status: chatRes.status,
      latencyMs: Date.now() - started,
      errorCode: mapped.code,
      message: scrub(detail ? `${mapped.message} ${detail}` : mapped.message, key),
    };
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
    return {
      ...baseResult,
      ok: false,
      latencyMs: Date.now() - started,
      errorCode: isAbort ? "timeout" : "network_error",
      message: scrub(
        isAbort
          ? `Connection timed out after ${timeoutMs}ms.`
          : `Network error reaching provider: ${err instanceof Error ? err.message : String(err)}`,
        key,
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}
