// Aesir atomic JSON config store.
//
// Location: $AESIR_DATA_DIR override, else %LOCALAPPDATA%\AesirContributor
// (Windows) or ~/.local/share/aesir-contributor (Linux, honoring
// $XDG_DATA_HOME). Writes are atomic (tmp file + rename) with a `.bak`
// copy of the previous file for corrupt-main recovery; files are 0600 on
// POSIX. Per-provider API keys and models are remembered independently so
// users can freely switch companies at any time.

import { chmod, copyFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import {
  buildOpenCodeProviderConfig,
  getAesirProvider,
  maskSecretHint,
  OPENAI_COMPATIBLE_PACKAGE,
} from "./providers";
import type { OpenCodeNativeProviderBlock, ProviderSelection } from "./providers";

export const DEFAULT_MAX_WORKERS = 12;
export const MIN_MAX_WORKERS = 1;
export const MAX_MAX_WORKERS = 64;

/**
 * Resolve the active worker ceiling from `AESIR_MAX_WORKERS` (default 12 when
 * unset or invalid, clamped to 1..64). Keeps desktop behavior identical when
 * the env var is unset while allowing high-RAM Linux / Colab hosts to scale.
 */
export function resolveAesirMaxWorkers(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AESIR_MAX_WORKERS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MAX_WORKERS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < MIN_MAX_WORKERS) return DEFAULT_MAX_WORKERS;
  return Math.min(MAX_MAX_WORKERS, parsed);
}

/** OpenCode provider/integration ID for key slot `slotIndex` (0 = primary). */
export function slotOpencodeProviderId(baseOpId: string, slotIndex: number): string {
  return slotIndex <= 0 ? baseOpId : `${baseOpId}_k${slotIndex + 1}`;
}

/** Normalize a list of API keys (array or comma/newline-delimited string). */
export function normalizeApiKeyList(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\r\n,]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export interface AesirConfig {
  gameDir: string;
  aesirApiKey: string;
  githubHandle: string;
  providerId: string;
  model: string;
  modelByProvider: Record<string, string>;
  apiKeyByProvider: Record<string, string>;
  /** Optional per-provider multi-key pool (write-only; redacted in every view). */
  apiKeysByProvider?: Record<string, string[]>;
  customBaseUrl: string;
  /** Optional reasoning effort override (e.g. "low" | "medium" | "high" | "max"). */
  reasoningEffort?: string;
  /** Optional per-instance discriminator for agent_id salting on shared hosts. */
  instanceId?: string;
  maxApiCalls: number;
  maxMatches: number;
  workerCount: number;
}

/**
 * NEUTRAL DEFAULT (owner directive): fresh configs pre-select NO provider.
 * `providerId`/`model` start empty and `modelByProvider` starts empty, so
 * the UI shows "Choose an AI provider…" and the user picks freely.
 * `meta_ember` remains in the curated registry (with zero restrictions) —
 * it is simply not promoted as the default. Existing saved configs that
 * name a provider (meta_ember or any other) keep loading unchanged.
 */
export const DEFAULT_CONFIG: AesirConfig = {
  gameDir: "",
  aesirApiKey: "",
  githubHandle: "",
  providerId: "",
  model: "",
  modelByProvider: {},
  apiKeyByProvider: {},
  apiKeysByProvider: {},
  customBaseUrl: "",
  reasoningEffort: "",
  instanceId: "",
  // Single source of truth for caps defaults (F-04): pool (hybrid_pool.ts)
  // and the UI (app.js / index.html) use these same values.
  maxApiCalls: 2000,
  maxMatches: 50,
  workerCount: 1,
};

export function createDefaultConfig(): AesirConfig {
  return {
    ...DEFAULT_CONFIG,
    modelByProvider: { ...DEFAULT_CONFIG.modelByProvider },
    apiKeyByProvider: {},
    apiKeysByProvider: {},
  };
}

export function resolveAesirDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.AESIR_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  const home = env.HOME?.trim() || homedir();
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) return path.join(localAppData, "AesirContributor");
    return path.join(home, "AppData", "Local", "AesirContributor");
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return path.join(path.resolve(xdg), "aesir-contributor");
  return path.join(home, ".local", "share", "aesir-contributor");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && v !== "") out[k] = v;
  }
  return out;
}

function stringListRecord(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(value)) {
    const keys = normalizeApiKeyList(v);
    if (keys.length > 0) out[k] = keys;
  }
  return out;
}

/** All saved API keys for a provider (deduplicated; primary key first). */
export function providerApiKeysOf(config: AesirConfig, providerId: string, presetId?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (k: string | undefined) => {
    const trimmed = k?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  const ids = presetId && presetId !== providerId ? [providerId, presetId] : [providerId];
  for (const id of ids) add(config.apiKeyByProvider[id]);
  for (const id of ids) {
    for (const k of config.apiKeysByProvider?.[id] ?? []) add(k);
  }
  return out;
}

function nonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/** Persisted worker preference: intrinsic 1..MAX_MAX_WORKERS bound only (no ambient env). */
function boundedRequestedWorkerCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.min(MAX_MAX_WORKERS, Math.floor(value))
    : DEFAULT_CONFIG.workerCount;
}

/** Effective runtime worker count: requested preference subject to the current env cap. */
function effectiveWorkerCount(requestedWorkerCount: number): number {
  return Math.min(resolveAesirMaxWorkers(), boundedRequestedWorkerCount(requestedWorkerCount));
}

function normalizeConfig(raw: unknown): AesirConfig {
  const base = createDefaultConfig();
  if (!isRecord(raw)) return base;
  const maxWorkers = resolveAesirMaxWorkers();
  const apiKeyByProvider = stringRecord(raw.apiKeyByProvider);
  const apiKeysByProvider = stringListRecord(raw.apiKeysByProvider);
  // Keep primary key in sync if apiKeysByProvider has keys without apiKeyByProvider.
  for (const [k, list] of Object.entries(apiKeysByProvider)) {
    if (!apiKeyByProvider[k] && list[0]) apiKeyByProvider[k] = list[0];
  }
  const merged: AesirConfig = {
    gameDir: typeof raw.gameDir === "string" ? raw.gameDir : base.gameDir,
    aesirApiKey: typeof raw.aesirApiKey === "string" ? raw.aesirApiKey : base.aesirApiKey,
    githubHandle: typeof raw.githubHandle === "string" ? raw.githubHandle : base.githubHandle,
    // Existing saved configs with any providerId load normally (non-empty
    // strings pass through verbatim). An explicit "" (or a missing field)
    // keeps the neutral no-selection default rather than inventing one.
    providerId: typeof raw.providerId === "string" ? raw.providerId : base.providerId,
    model: typeof raw.model === "string" ? raw.model : base.model,
    modelByProvider: { ...base.modelByProvider, ...stringRecord(raw.modelByProvider) },
    apiKeyByProvider,
    apiKeysByProvider,
    customBaseUrl: typeof raw.customBaseUrl === "string" ? raw.customBaseUrl : base.customBaseUrl,
    reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort.trim().toLowerCase() : base.reasoningEffort,
    instanceId: typeof raw.instanceId === "string" ? raw.instanceId.trim() : base.instanceId,
    maxApiCalls: nonNegativeInt(raw.maxApiCalls, base.maxApiCalls),
    maxMatches: nonNegativeInt(raw.maxMatches, base.maxMatches),
    // Clamped (AGENT-01d): a hand-edited config cannot spawn unbounded workers.
    workerCount:
      typeof raw.workerCount === "number" && Number.isFinite(raw.workerCount) && raw.workerCount >= 1
        ? Math.min(maxWorkers, Math.floor(raw.workerCount))
        : base.workerCount,
  };
  // Keep modelByProvider in sync with the active selection.
  if (merged.providerId && merged.model) merged.modelByProvider[merged.providerId] = merged.model;
  return merged;
}

async function writeFilePosix0600(filePath: string, data: string): Promise<void> {
  await writeFile(filePath, data, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(filePath, 0o600).catch(() => undefined);
  }
}

/**
 * Atomic JSON write: write tmp sibling (0600), snapshot current file to
 * `<file>.bak`, then rename over the target. On POSIX the result is 0600.
 */
async function atomicWriteJson(filePath: string, data: unknown, options?: { preserveExistingBackup?: boolean }): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(dir, 0o700).catch(() => undefined);
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFilePosix0600(tmp, `${JSON.stringify(data, null, 2)}\n`);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  try {
    if (!options?.preserveExistingBackup) await copyFile(filePath, `${filePath}.bak`);
    // A pre-existing loose `.bak` keeps its mode across copyFile; re-lock it
    // so the backup never holds secrets world-readable (SECRET-03).
    if (process.platform !== "win32") await chmod(`${filePath}.bak`, 0o600).catch(() => undefined);
  } catch {
    // No pre-existing file: nothing to back up.
  }
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  if (process.platform !== "win32") await chmod(filePath, 0o600).catch(() => undefined);
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
      throw new Error(
        `OpenCode JSON file ${filePath} must contain a top-level JSON object. Fix or remove that file, then retry syncing to OpenCode.`,
      );
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
    if (error instanceof Error && error.message.startsWith('OpenCode JSON file ')) throw error;
    if (error instanceof SyntaxError) {
      throw new Error(
        `Could not parse OpenCode JSON file ${filePath} as JSON. Fix or remove that file, then retry syncing to OpenCode.`,
      );
    }
    throw new Error(
      `Could not read OpenCode JSON file ${filePath}. Fix its permissions or remove/replace that file, then retry syncing to OpenCode.`,
    );
  }
}

export interface RedactedApiKeyInfo {
  hasKey: boolean;
  hint: string | null;
  keyCount?: number;
  hints?: string[];
}

export interface RedactedAesirConfig {
  gameDir: string;
  githubHandle: string;
  providerId: string;
  model: string;
  modelByProvider: Record<string, string>;
  customBaseUrl: string;
  reasoningEffort: string;
  instanceId: string;
  maxApiCalls: number;
  maxMatches: number;
  workerCount: number;
  /** Active provider has a saved key. */
  hasKey: boolean;
  apiKeyHint: string | null;
  activeKeyCount: number;
  hasAesirApiKey: boolean;
  aesirApiKeyHint: string | null;
  /** Per-provider redacted key state; values are NEVER raw keys. */
  apiKeyByProvider: Record<string, RedactedApiKeyInfo>;
  apiKeys: Record<string, RedactedApiKeyInfo>;
}

/** Pure redaction: NEVER returns raw API keys (only hasKey + last-4 hint). */
export function redactConfig(config: AesirConfig): RedactedAesirConfig {
  const apiKeyByProvider: Record<string, RedactedApiKeyInfo> = {};
  const allProviderIds = new Set([
    ...Object.keys(config.apiKeyByProvider),
    ...Object.keys(config.apiKeysByProvider ?? {}),
  ]);
  for (const providerId of allProviderIds) {
    const keys = providerApiKeysOf(config, providerId);
    if (keys.length === 0) continue;
    const hints = keys.map((k) => maskSecretHint(k)).filter((h): h is string => h !== null);
    apiKeyByProvider[providerId] = {
      hasKey: true,
      hint: hints[0] ?? null,
      ...(keys.length > 1 ? { keyCount: keys.length, hints } : {}),
    };
  }
  const activeKeys = config.providerId ? providerApiKeysOf(config, config.providerId) : [];
  const activeKey = activeKeys[0] ?? "";
  return {
    gameDir: config.gameDir,
    githubHandle: config.githubHandle,
    providerId: config.providerId,
    model: config.model,
    modelByProvider: { ...config.modelByProvider },
    customBaseUrl: config.customBaseUrl,
    reasoningEffort: config.reasoningEffort ?? "",
    instanceId: config.instanceId ?? "",
    maxApiCalls: config.maxApiCalls,
    maxMatches: config.maxMatches,
    workerCount: config.workerCount,
    hasKey: activeKey !== "",
    apiKeyHint: maskSecretHint(activeKey),
    activeKeyCount: activeKeys.length,
    hasAesirApiKey: config.aesirApiKey !== "",
    aesirApiKeyHint: maskSecretHint(config.aesirApiKey),
    apiKeyByProvider,
    apiKeys: apiKeyByProvider,
  };
}

/** Redacted view for the UI. Accepts a full config; defaults if omitted. */
export function getRedactedConfig(config: AesirConfig = createDefaultConfig()): RedactedAesirConfig {
  return redactConfig(normalizeConfig(config));
}

export interface AesirConfigStoreOptions {
  dir?: string;
  dataDir?: string;
  filePath?: string;
}

export interface SyncToOpenCodeAuthOptions {
  /** Directory holding opencode.json + auth.json (tests / embedded hosts). */
  configDir?: string;
  configPath?: string;
  authPath?: string;
}

export interface SyncToOpenCodeAuthResult {
  providerId: string;
  opencodeProviderId: string;
  /** All OpenCode provider IDs written (length > 1 when multi-key is configured). */
  opencodeProviderIds: string[];
  model: string;
  modelRef: string;
  configDir: string;
  configPath: string;
  authPath: string;
  wroteAuth: boolean;
  /**
   * Provider block WITHOUT the raw key (`auth` stripped, SECRET-03): callers
   * may log/return this safely. The key itself only ever lands in auth.json.
   */
  providerConfig: Omit<ReturnType<typeof buildOpenCodeProviderConfig>, "auth"> & { auth: Record<string, never> };
}

export function resolveOpenCodeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env.OPENCODE_CONFIG_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData) return path.join(appData, "opencode");
    return path.join(homedir(), "AppData", "Roaming", "opencode");
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(path.resolve(xdg), "opencode");
  return path.join(homedir(), ".config", "opencode");
}

type SyncInput = Partial<AesirConfig> & {
  apiKey?: string;
  api_key?: string;
  apiKeys?: string[] | string;
  api_keys?: string[] | string;
  provider_id?: string;
  model_id?: string;
  customBaseURL?: string;
  reasoning_effort?: string;
};

function resolveSyncApiKeys(
  input: SyncInput,
  config: AesirConfig,
  providerId: string,
  presetId?: string,
): string[] {
  const explicitList =
    input.apiKeys !== undefined || input.api_keys !== undefined
      ? normalizeApiKeyList(input.apiKeys ?? input.api_keys)
      : [];
  const explicitSingle = (input.apiKey ?? input.api_key)?.trim();
  if (explicitList.length > 0) {
    return explicitSingle && !explicitList.includes(explicitSingle)
      ? [explicitSingle, ...explicitList]
      : explicitList;
  }
  if (explicitSingle) return [explicitSingle];
  return providerApiKeysOf(config, providerId, presetId);
}

/** Slot index for a `<base>_k<N>` (N>=2) provider id, else undefined. */
function staleSlotIndex(id: string, baseOpId: string): number | undefined {
  const prefix = `${baseOpId}_k`;
  if (!id.startsWith(prefix)) return undefined;
  const suffix = id.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return undefined;
  const n = Number.parseInt(suffix, 10);
  return Number.isFinite(n) && n >= 2 ? n - 1 : undefined;
}

/** Drop `<base>_k<N>` entries whose slot index is >= slotCount (key list shrank). */
function pruneStaleSlotEntries<T>(record: Record<string, T>, baseOpId: string, slotCount: number): Record<string, T> {
  const out = { ...record };
  for (const id of Object.keys(out)) {
    const idx = staleSlotIndex(id, baseOpId);
    if (idx !== undefined && idx >= slotCount) delete out[id];
  }
  return out;
}

/**
 * Write/update OpenCode's config (`opencode.json`: provider block + default
 * model, secret-free) and auth (`auth.json`: `{type:"api",key}`, 0600) so a
 * provider/model/key change takes effect seamlessly. Other providers and
 * unrelated config keys are preserved.
 */
export async function syncToOpenCodeAuth(
  input: SyncInput = {},
  options: SyncToOpenCodeAuthOptions = {},
): Promise<SyncToOpenCodeAuthResult> {
  const config = normalizeConfig(input);
  const providerId = input.providerId ?? input.provider_id ?? config.providerId;
  if (!providerId) {
    throw new Error("No provider selected — choose an AI provider before syncing to OpenCode.");
  }
  const preset = getAesirProvider(providerId);
  const explicitModel = input.model ?? input.model_id;
  const rememberedModel = input.modelByProvider?.[providerId];
  // Partial inputs (no modelByProvider map) fall back to the preset default;
  // full configs use the remembered per-provider model.
  const model =
    explicitModel ??
    rememberedModel ??
    (input.modelByProvider ? (config.modelByProvider[providerId] ?? preset?.defaultModel ?? config.model) : (preset?.defaultModel ?? config.model));
  const customBaseUrl =
    input.customBaseUrl ??
    input.customBaseURL ??
    (!preset || preset.customBaseUrlEditable ? config.customBaseUrl : undefined);
  // Never fall back to config.aesirApiKey (the coordinator ak_ key is NOT an AI provider key).
  const apiKeys = resolveSyncApiKeys(input, config, providerId, preset?.id);
  const apiKey = apiKeys[0];
  const explicitReasoning = input.reasoningEffort ?? input.reasoning_effort ?? (config.reasoningEffort || undefined);

  const selection: ProviderSelection = {
    providerId,
    model,
    ...(customBaseUrl ? { customBaseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(explicitReasoning ? { reasoningEffort: explicitReasoning } : {}),
  };
  const providerConfig = buildOpenCodeProviderConfig(selection);
  const opId = providerConfig.opencodeProviderId;
  const baseBlock = providerConfig.providers[opId]!;
  const slotCount = Math.max(1, apiKeys.length);
  const opencodeProviderIds: string[] = [];
  const nextProviderBlocks: Record<string, OpenCodeNativeProviderBlock> = {};
  for (let i = 0; i < slotCount; i++) {
    const slotOpId = slotOpencodeProviderId(opId, i);
    opencodeProviderIds.push(slotOpId);
    if (i === 0) {
      nextProviderBlocks[slotOpId] = baseBlock;
    } else {
      nextProviderBlocks[slotOpId] = {
        ...baseBlock,
        ...(baseBlock.canonical
          ? { canonical: baseBlock.canonical }
          : preset && preset.id !== "custom"
            ? { canonical: opId }
            : {}),
        settings: {
          ...baseBlock.settings,
          ...(baseBlock.package === OPENAI_COMPATIBLE_PACKAGE ? { provider: slotOpId } : {}),
        },
      };
    }
  }

  const configDir = options.configDir
    ? path.resolve(options.configDir)
    : options.configPath || options.authPath
      ? path.dirname(path.resolve(options.configPath ?? options.authPath!))
      : resolveOpenCodeConfigDir();
  const configPath = options.configPath ? path.resolve(options.configPath) : path.join(configDir, "opencode.json");
  const authPath = options.authPath ? path.resolve(options.authPath) : path.join(path.dirname(configPath), "auth.json");

  // opencode.json: merge the NATIVE v2 provider block (`providers.<opId>`) +
  // native model selection. The block is secret-free by construction (the
  // key only ever goes to auth.json / the live credential store). Older Aesir
  // builds wrote the legacy V1 `provider.<opId>` entry, whose migrator drops
  // `package`/`canonical`; remove ours so it cannot conflict with the native
  // entry, keeping every other (user-owned) legacy provider untouched.
  const existingConfig = (await readJsonObject(configPath)) ?? {};
  // Validate auth.json before the first write so corrupt or wrong-type auth cannot cause a partial sync.
  const prevalidatedAuth = await readJsonObject(authPath);
  const existingProviders = isRecord(existingConfig.providers) ? existingConfig.providers : {};
  const { [opId]: _staleLegacyBlock, ...legacyProviders } = isRecord(existingConfig.provider)
    ? existingConfig.provider
    : {};
  const { provider: _legacyProviderMap, ...rest } = existingConfig;
  const prunedLegacyProviders = pruneStaleSlotEntries(legacyProviders, opId, slotCount);
  const prunedProviders = pruneStaleSlotEntries(existingProviders, opId, slotCount);
  const nextConfig: Record<string, unknown> = {
    ...rest,
    ...(Object.keys(prunedLegacyProviders).length > 0 ? { provider: prunedLegacyProviders } : {}),
    providers: { ...prunedProviders, ...nextProviderBlocks },
    model: providerConfig.opencodeConfig.model,
    // Avoid premature background compaction / 50 KiB inline tool-output truncation
    // on large x86 disassembly & diff turns unless explicitly configured by the user.
    ...(rest.compaction === undefined ? { compaction: { auto: true, background: false, buffer: "5%" } } : {}),
    ...(rest.tool_output === undefined ? { tool_output: { max_lines: 20_000, max_bytes: 524_288 } } : {}),
  };
  await atomicWriteJson(configPath, nextConfig);

  // auth.json: only place the raw key is written by the file path (0600).
  // NOTE (live bug #1): the v2.5.1 runtime does NOT read legacy auth.json
  // provider keys after DB init — it resolves secrets from the SQLite
  // credential store (`POST /api/credential`). This write is kept ONLY as a
  // legacy fallback/compat shim; the live credential sync happens in
  // `syncCredentialToOpenCode` and is wired by the controller.
  let wroteAuth = false;
  if (apiKeys.length > 0) {
    const existingAuth = prevalidatedAuth ?? {};
    const authPatch: Record<string, { type: "api"; key: string }> = {};
    for (let i = 0; i < apiKeys.length; i++) {
      authPatch[slotOpencodeProviderId(opId, i)] = { type: "api", key: apiKeys[i]! };
    }
    await atomicWriteJson(authPath, {
      ...pruneStaleSlotEntries(existingAuth, opId, apiKeys.length),
      ...authPatch,
    });
    wroteAuth = true;
  } else {
    const existingAuth = prevalidatedAuth;
    if (existingAuth && (opId in existingAuth || Object.keys(existingAuth).some((id) => staleSlotIndex(id, opId) !== undefined))) {
      const next = pruneStaleSlotEntries(existingAuth, opId, 0);
      delete next[opId];
      await atomicWriteJson(authPath, next);
      wroteAuth = true;
    }
  }

  const { auth: _strippedSecret, ...safeProviderConfig } = providerConfig;
  return {
    providerId: providerConfig.providerId,
    opencodeProviderId: opId,
    opencodeProviderIds,
    model: providerConfig.model,
    modelRef: providerConfig.modelRef,
    configDir: path.dirname(configPath),
    configPath,
    authPath,
    wroteAuth,
    providerConfig: { ...safeProviderConfig, auth: {} },
  };
}

// ---------------------------------------------------------------------------
// Live credential sync (live bug #1)
//
// The v2.5.1 runtime resolves provider secrets from the SQLite credential
// store via `POST /api/credential` — the legacy `auth.json` `{type:"api",key}`
// file written above is ignored after DB init, so workers launched with
// only that file got `401 invalid_api_key` while `/providers/test` (which
// probes the endpoint directly with the saved key) returned 200.
//
// This helper pushes the ACTIVE provider's key into the live server:
//   GET  /api/credential                          -> find identical ACTIVE key
//   POST /api/credential {integrationID, value:{type:"key",key}, label:"aesir"}
//                                                  (auto-activates on create)
//   POST /api/credential/:id/activate             (only if an identical but
//                                                  inactive entry exists)
// Authentication is the stock server Basic credential `opencode:<password>`.
// Returns a secret-free summary (never the key itself).
// ---------------------------------------------------------------------------

export interface SyncToLiveCredentialOptions {
  /** Live OpenCode base URL (the same server the pool will drive). */
  baseUrl: string;
  /** Stock server password; sent as `Basic opencode:<password>`. */
  password?: string;
  /** Injectable fetch (tests); defaults to global fetch. */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface SyncToLiveCredentialResult {
  providerId: string;
  opencodeProviderId: string;
  /** All OpenCode integration/provider IDs synced (length > 1 for multi-key). */
  opencodeProviderIds: string[];
  model: string;
  integrationID: string;
  /** "existing" = identical active credential already present; "created" = new. */
  action: "existing" | "created" | "activated";
  credentialID?: string;
}

/**
 * Push the selected provider's API key(s) into the live OpenCode credential
 * store. The provider definition itself (baseURL/npm/model) is written to
 * the watched global config file by `syncToOpenCodeAuth` and picked up by
 * core's config watcher (~100 ms debounce) — `PATCH /api/experimental/config`
 * cannot set providers/model (its Patch schema is {shell, agents, experimental}).
 */
export async function syncToLiveCredential(
  input: SyncInput & Partial<AesirConfig>,
  options: SyncToLiveCredentialOptions,
): Promise<SyncToLiveCredentialResult> {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.password) {
    headers.Authorization = `Basic ${Buffer.from(`opencode:${options.password}`, "utf8").toString("base64")}`;
  }

  // Resolve preset + key(s) exactly like syncToOpenCodeAuth does.
  const config = normalizeConfig(input);
  const providerId = input.providerId ?? input.provider_id ?? config.providerId;
  if (!providerId) {
    throw new Error("No provider selected — choose an AI provider before syncing to OpenCode.");
  }
  const preset = getAesirProvider(providerId);
  const explicitModel = input.model ?? input.model_id;
  const rememberedModel = input.modelByProvider?.[providerId];
  const model =
    explicitModel ??
    rememberedModel ??
    (input.modelByProvider ? (config.modelByProvider[providerId] ?? preset?.defaultModel ?? config.model) : (preset?.defaultModel ?? config.model));
  // Never fall back to config.aesirApiKey (coordinator ak_ key must never go to an AI provider).
  const apiKeys = resolveSyncApiKeys(input, config, providerId, preset?.id);
  const apiKey = apiKeys[0];
  if (!apiKey) {
    throw new Error(`No API key saved for provider "${providerId}" — save a key before starting workers.`);
  }
  const customBaseUrl =
    input.customBaseUrl ??
    input.customBaseURL ??
    (!preset || preset.customBaseUrlEditable ? config.customBaseUrl : undefined);
  const explicitReasoning = input.reasoningEffort ?? input.reasoning_effort ?? (config.reasoningEffort || undefined);
  const selection: ProviderSelection = {
    providerId,
    model,
    ...(customBaseUrl ? { customBaseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(explicitReasoning ? { reasoningEffort: explicitReasoning } : {}),
  };
  const providerConfig = buildOpenCodeProviderConfig(selection);
  const baseIntegrationID = providerConfig.opencodeProviderId;

  const readJson = async (res: Response): Promise<unknown> => {
    const text = typeof res.text === "function" ? await res.text().catch(() => "") : "";
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return { raw: text };
    }
  };

  const credSignal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);

  // 1. Fetch current credential list once; check/create each key slot.
  const listRes = await fetchImpl(`${baseUrl}/api/credential`, {
    method: "GET",
    headers,
    signal: credSignal,
  });
  if (!(listRes.ok || (listRes.status >= 200 && listRes.status < 300))) {
    throw new Error(`Live credential list failed (HTTP ${listRes.status})`);
  }
  const parsed = asRecord(await readJson(listRes));
  const entries = Array.isArray(parsed.data) ? (parsed.data as Array<Record<string, unknown>>) : [];

  const opencodeProviderIds: string[] = [];
  let primaryAction: "existing" | "created" | "activated" = "created";
  let primaryCredentialID: string | undefined;

  for (let i = 0; i < apiKeys.length; i++) {
    const slotKey = apiKeys[i]!;
    const integrationID = slotOpencodeProviderId(baseIntegrationID, i);
    opencodeProviderIds.push(integrationID);
    const sameIntegration = entries.filter((e) => e.integrationID === integrationID);
    const identicalActive = sameIntegration.find(
      (e) =>
        e.active === true &&
        isRecord(e.value) &&
        e.value.type === "key" &&
        (e.value as Record<string, unknown>).key === slotKey,
    );
    if (identicalActive) {
      if (i === 0) {
        primaryAction = "existing";
        primaryCredentialID = typeof identicalActive.id === "string" ? identicalActive.id : undefined;
      }
      continue;
    }
    const identicalInactive = sameIntegration.find(
      (e) =>
        isRecord(e.value) &&
        e.value.type === "key" &&
        (e.value as Record<string, unknown>).key === slotKey,
    );
    if (identicalInactive && typeof identicalInactive.id === "string" && identicalInactive.id) {
      let act: Response | undefined;
      try {
        act = await fetchImpl(
          `${baseUrl}/api/credential/${encodeURIComponent(identicalInactive.id)}/activate`,
          { method: "POST", headers, signal: credSignal },
        );
      } catch {
        act = undefined;
      }
      if (!act || !(act.ok || (act.status >= 200 && act.status < 300))) {
        throw new Error(
          act ? `Live credential activate failed (HTTP ${act.status})` : "Live credential activate failed (network error)",
        );
      }
      if (i === 0) {
        primaryAction = "activated";
        primaryCredentialID = identicalInactive.id;
      }
      continue;
    }

    const createRes = await fetchImpl(`${baseUrl}/api/credential`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        integrationID,
        value: { type: "key", key: slotKey },
        label: i === 0 ? "aesir" : `aesir-k${i + 1}`,
      }),
      signal: credSignal,
    });
    if (!(createRes.ok || (createRes.status >= 200 && createRes.status < 300))) {
      const detail = asRecord(await readJson(createRes));
      throw new Error(
        `Live credential sync failed (HTTP ${createRes.status}${typeof detail.message === "string" ? `: ${detail.message}` : ""})`,
      );
    }
    const created = (await readJson(createRes)) as Record<string, unknown>;
    const data = asRecord(created.data);
    if (i === 0) {
      primaryAction = "created";
      primaryCredentialID = typeof data.id === "string" ? data.id : undefined;
    }
  }

  // Prune stale live slot credentials when the key list shrank (best-effort).
  for (const entry of entries) {
    const eid = typeof entry.integrationID === "string" ? entry.integrationID : "";
    const slotIdx = staleSlotIndex(eid, baseIntegrationID);
    if (slotIdx === undefined || slotIdx < apiKeys.length) continue;
    const credId = typeof entry.id === "string" ? entry.id : "";
    if (!credId) continue;
    try {
      await fetchImpl(`${baseUrl}/api/credential/${encodeURIComponent(credId)}`, {
        method: "DELETE",
        headers,
        signal: credSignal,
      });
    } catch {
      /* best-effort prune: stale entries are simply unused */
    }
  }

  return {
    providerId: providerConfig.providerId,
    opencodeProviderId: baseIntegrationID,
    opencodeProviderIds,
    model: providerConfig.model,
    integrationID: baseIntegrationID,
    action: primaryAction,
    credentialID: primaryCredentialID,
  };
}

export class AesirConfigStore {
  readonly dir: string;
  readonly filePath: string;
  readonly backupPath: string;
  private cached: AesirConfig | undefined;
  private requestedWorkerCount: number | undefined;
  private saveChain: Promise<unknown> = Promise.resolve();

  constructor(options: AesirConfigStoreOptions = {}) {
    const dir = options.filePath
      ? path.dirname(path.resolve(options.filePath))
      : path.resolve(options.dir ?? options.dataDir ?? resolveAesirDataDir());
    this.dir = dir;
    this.filePath = options.filePath ? path.resolve(options.filePath) : path.join(dir, "config.json");
    this.backupPath = `${this.filePath}.bak`;
  }

  /**
   * Load config. Corrupt main file falls back to `.bak` (and restores it);
   * both corrupt/missing yields defaults. Never throws on bad JSON.
   */
  async load(force = false): Promise<AesirConfig> {
    if (this.cached && !force) return this.cached;
    const main = await this.readConfigFile(this.filePath);
    if (main) {
      this.cached = main;
      return main;
    }
    const backup = await this.readConfigFile(this.backupPath);
    if (backup) {
      // Restore the backup over the corrupt main file, preserving the
      // persisted requested worker count (not the env-clamped effective one).
      const requestedWorkerCount = this.requestedWorkerCount ?? backup.workerCount;
      await atomicWriteJson(this.filePath, { ...backup, workerCount: requestedWorkerCount }, { preserveExistingBackup: true }).catch(() => undefined);
      this.cached = backup;
      return backup;
    }
    this.requestedWorkerCount = DEFAULT_CONFIG.workerCount;
    this.cached = createDefaultConfig();
    return this.cached;
  }

  async reload(): Promise<AesirConfig> {
    return this.load(true);
  }

  private async readConfigFile(filePath: string): Promise<AesirConfig | undefined> {
    try {
      const text = await readFile(filePath, "utf8");
      const raw = JSON.parse(text) as unknown;
      // Remember the persisted preference bounded only by the intrinsic
      // maximum, even though normalizeConfig returns the effective count.
      this.requestedWorkerCount = boundedRequestedWorkerCount(isRecord(raw) ? raw.workerCount : undefined);
      return normalizeConfig(raw);
    } catch {
      return undefined;
    }
  }

  /** Merge patch (records merge per-key) and atomically persist (serialized). */
  async save(patch: Partial<AesirConfig>): Promise<AesirConfig> {
    const run = this.saveChain.then(
      () => this.saveUnlocked(patch),
      () => this.saveUnlocked(patch),
    );
    this.saveChain = run.catch(() => undefined);
    return run;
  }

  private async saveUnlocked(patch: Partial<AesirConfig>): Promise<AesirConfig> {
    const current = await this.load();
    // Empty-string values in a record patch delete that provider's entry,
    // so `apiKeyByProvider: { anthropic: "" }` clears exactly that key.
    const mergeRecord = (base: Record<string, string>, patchRec?: Record<string, string>) => {
      const out = { ...base };
      for (const [k, v] of Object.entries(patchRec ?? {})) {
        if (v) out[k] = v;
        else delete out[k];
      }
      return out;
    };
    const mergeListRecord = (
      base: Record<string, string[]> | undefined,
      patchRec?: Record<string, string[]>,
    ) => {
      const out: Record<string, string[]> = { ...(base ?? {}) };
      for (const [k, v] of Object.entries(patchRec ?? {})) {
        const cleaned = normalizeApiKeyList(v);
        if (cleaned.length > 0) out[k] = cleaned;
        else delete out[k];
      }
      return out;
    };
    const mergedApiKeyByProvider = mergeRecord(current.apiKeyByProvider, patch.apiKeyByProvider);
    const mergedApiKeysByProvider = mergeListRecord(current.apiKeysByProvider, patch.apiKeysByProvider);
    // Reconcile primary/list patches so clears cannot be resurrected by stale entries.
    const touchedProviders = new Set<string>([
      ...Object.keys(patch.apiKeyByProvider ?? {}),
      ...Object.keys(patch.apiKeysByProvider ?? {}),
    ]);
    for (const providerId of touchedProviders) {
      const hasPrimaryPatch = Object.prototype.hasOwnProperty.call(patch.apiKeyByProvider ?? {}, providerId);
      const hasListPatch = Object.prototype.hasOwnProperty.call(patch.apiKeysByProvider ?? {}, providerId);
      const primaryPatch = hasPrimaryPatch ? patch.apiKeyByProvider?.[providerId] : undefined;
      const primaryIsClear = hasPrimaryPatch && (typeof primaryPatch !== 'string' || primaryPatch.trim() === '');
      const cleanedListPatch = hasListPatch ? normalizeApiKeyList(patch.apiKeysByProvider?.[providerId]) : undefined;
      if (hasListPatch && !hasPrimaryPatch) {
        if (cleanedListPatch && cleanedListPatch.length > 0) {
          mergedApiKeysByProvider[providerId] = [...cleanedListPatch];
          mergedApiKeyByProvider[providerId] = cleanedListPatch[0]!;
        } else {
          delete mergedApiKeysByProvider[providerId];
          delete mergedApiKeyByProvider[providerId];
        }
      } else if (hasPrimaryPatch && primaryIsClear) {
        delete mergedApiKeyByProvider[providerId];
        if (cleanedListPatch && cleanedListPatch.length > 0) {
          mergedApiKeysByProvider[providerId] = [...cleanedListPatch];
          mergedApiKeyByProvider[providerId] = cleanedListPatch[0]!;
        } else {
          delete mergedApiKeysByProvider[providerId];
        }
      } else if (hasPrimaryPatch && !hasListPatch && typeof primaryPatch === 'string') {
        const primary = primaryPatch.trim();
        mergedApiKeyByProvider[providerId] = primary;
        const existing = mergedApiKeysByProvider[providerId];
        if (existing?.length) {
          mergedApiKeysByProvider[providerId] = [primary, ...existing.filter(key => key !== primary)];
        }
      }
    }
    const hasExplicitWorkerCount = Object.prototype.hasOwnProperty.call(patch, "workerCount");
    const requestedWorkerCount = hasExplicitWorkerCount
      ? boundedRequestedWorkerCount(patch.workerCount)
      : (this.requestedWorkerCount ?? boundedRequestedWorkerCount(current.workerCount));
    const normalized = normalizeConfig({
      ...current,
      ...patch,
      modelByProvider: mergeRecord(current.modelByProvider, patch.modelByProvider),
      apiKeyByProvider: mergedApiKeyByProvider,
      apiKeysByProvider: mergedApiKeysByProvider,
    });
    const next: AesirConfig = { ...normalized, workerCount: effectiveWorkerCount(requestedWorkerCount) };
    const persisted: AesirConfig = { ...next, workerCount: requestedWorkerCount };
    await atomicWriteJson(this.filePath, persisted);
    this.requestedWorkerCount = requestedWorkerCount;
    this.cached = next;
    return next;
  }

  async update(patch: Partial<AesirConfig>): Promise<AesirConfig> {
    return this.save(patch);
  }

  /** Remember (or clear, with "") the API key for exactly one provider. */
  async setApiKeyForProvider(providerId: string, apiKey: string): Promise<AesirConfig> {
    // Pass the value (or "" to clear) through save()'s record merge so the
    // deletion actually lands; other providers' keys are untouched.
    const trimmed = apiKey.trim();
    return this.save({
      apiKeyByProvider: { [providerId]: trimmed },
      apiKeysByProvider: { [providerId]: trimmed ? [trimmed] : [] },
    });
  }

  /** Remember (or clear, with []) multiple API keys for one provider (round-robin/failover). */
  async setApiKeysForProvider(providerId: string, apiKeys: string[] | string): Promise<AesirConfig> {
    const cleaned = normalizeApiKeyList(apiKeys);
    return this.save({
      apiKeyByProvider: { [providerId]: cleaned[0] ?? "" },
      apiKeysByProvider: { [providerId]: cleaned },
    });
  }

  /** Remember the chosen model for exactly one provider. */
  async rememberModel(providerId: string, model: string): Promise<AesirConfig> {
    return this.save({ modelByProvider: { [providerId]: model } });
  }

  /**
   * Switch active provider. Restores that provider's remembered model when
   * no explicit model is given, so switching companies back and forth
   * preserves each company's model (and key, untouched here).
   */
  async selectProvider(providerId: string, model?: string): Promise<AesirConfig> {
    const current = await this.load();
    const preset = getAesirProvider(providerId);
    const resolvedId = preset?.id ?? providerId;
    const resolvedModel =
      model ?? current.modelByProvider[resolvedId] ?? preset?.defaultModel ?? current.model;
    return this.save({
      providerId: resolvedId,
      model: resolvedModel,
      modelByProvider: { [resolvedId]: resolvedModel },
    });
  }

  /** Redacted view of the given (or last loaded/saved) config. Sync. */
  getRedactedConfig(config?: AesirConfig): RedactedAesirConfig {
    return redactConfig(config ?? this.cached ?? createDefaultConfig());
  }

  async syncToOpenCodeAuth(
    config?: AesirConfig,
    options?: SyncToOpenCodeAuthOptions,
  ): Promise<SyncToOpenCodeAuthResult> {
    const effective = config ?? (await this.load());
    return syncToOpenCodeAuth(effective, options);
  }

  /**
   * Live half of the provider sync (bug #1): push the active provider's key
   * into the running server's credential store via `POST /api/credential`.
   * Pair with `syncToOpenCodeAuth` (provider definition file write) so BOTH
   * halves land before workers start.
   */
  async syncToLiveCredential(
    config?: AesirConfig,
    options?: SyncToLiveCredentialOptions,
  ): Promise<SyncToLiveCredentialResult> {
    if (!options?.baseUrl) {
      throw new Error("syncToLiveCredential requires options.baseUrl (the live OpenCode server URL).");
    }
    const effective = config ?? (await this.load());
    return syncToLiveCredential(effective, options);
  }
}

export const defaultConfigStore = new AesirConfigStore();

export async function loadConfig(): Promise<AesirConfig> {
  return defaultConfigStore.load();
}

export async function saveConfig(patch: Partial<AesirConfig>): Promise<AesirConfig> {
  return defaultConfigStore.save(patch);
}

export async function updateConfig(patch: Partial<AesirConfig>): Promise<AesirConfig> {
  return defaultConfigStore.update(patch);
}
