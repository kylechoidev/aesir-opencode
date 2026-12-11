/**
 * Project Aesir — barrel for the server-side contributor stack.
 *
 * Re-exports the HTTP router/controller (`routes.ts`) plus the core helpers
 * the UI-facing layer is composed from. Hosts (launcher / CLI) should import
 * from here rather than reaching into individual modules.
 */

export {
  AESIR_VERSION,
  AesirController,
  AesirEventHub,
  HttpProblem,
  createAesirRouter,
  createAesirStaticRouter,
  createHybridPool,
  createStubPool,
  launcherAuthMiddleware,
  pickFolderWindows,
  scrub,
} from "./routes"
export type {
  AesirControllerOptions,
  AesirEventInput,
  HybridPoolFactory,
  HybridPoolFactoryOptions,
  LauncherAuthOptions,
  PoolIdentity,
  WorkerPoolLike,
  WorkerStartOptions,
} from "./routes"
export { AesirHybridPool, OpenCodeSessionDriver } from "./hybrid_pool"
export type { AesirHybridPoolOptions, SessionDriver, SessionRunRequest, SessionRunResult } from "./hybrid_pool"

export { deriveModelAgentId, deriveWorkerAgentId, matchesMachinePrefix } from "./agent_id"
export { AesirConfigStore, createDefaultConfig, redactConfig, resolveAesirDataDir } from "./config"
export type { AesirConfig, RedactedAesirConfig } from "./config"
export { CoordClient, CoordError, DEFAULT_BASE_URL, scrubSecrets } from "./coord_client"
export { autoDetectGameFolder, detectGogFolders, verifyGameFolder } from "./gog_detect"
export { ensureKit, ensureToolchain, resolvePythonCommand } from "./kit_setup"
export { PairingManager } from "./pairing"
export { AESIR_PROVIDERS, getAesirProvider, testProviderConnection } from "./providers"
export type {
  AesirConfig as AesirConfigShape,
  AesirEvent,
  AesirStatus,
  ProviderPreset,
  SelectedModel,
  WorkerPoolState,
} from "./types"
