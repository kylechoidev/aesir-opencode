import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AesirConfigStore, createDefaultConfig } from "../../src/aesir/config";
import type { AesirConfig } from "../../src/aesir/config";

type SeededConfig = AesirConfig;

function seededConfig(workerCount: number): SeededConfig {
  return { ...createDefaultConfig(), githubHandle: "seeded-user", workerCount };
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readPersistedConfig(dir: string): Promise<SeededConfig> {
  return JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")) as SeededConfig;
}

async function withSeededConfig<T>(workerCount: number, run: (dir: string) => Promise<T>): Promise<T> {
  const savedCap = process.env.AESIR_MAX_WORKERS;
  const dir = await mkdtemp(path.join(tmpdir(), "aesir-worker-preference-"));
  try {
    await writeJson(path.join(dir, "config.json"), seededConfig(workerCount));
    return await run(dir);
  } finally {
    if (savedCap === undefined) {
      delete process.env.AESIR_MAX_WORKERS;
    } else {
      process.env.AESIR_MAX_WORKERS = savedCap;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function setWorkerCap(value: string | undefined): void {
  if (value === undefined) {
    delete process.env.AESIR_MAX_WORKERS;
  } else {
    process.env.AESIR_MAX_WORKERS = value;
  }
}

test("temporary low env cap does not lose saved preference on unrelated save", async () => {
  await withSeededConfig(48, async (dir) => {
    setWorkerCap("4");
    const store = new AesirConfigStore({ dir });
    const loaded = await store.load(true);
    expect(loaded.workerCount).toBe(4);

    const saved = await store.save({ githubHandle: "unrelated-change" });
    expect(saved.githubHandle).toBe("unrelated-change");
    expect(saved.workerCount).toBe(4);
    expect((await readPersistedConfig(dir)).workerCount).toBe(48);
    expect((await readPersistedConfig(dir)).githubHandle).toBe("unrelated-change");

    setWorkerCap(undefined);
    const defaultCapped = await new AesirConfigStore({ dir }).load(true);
    expect(defaultCapped.workerCount).toBe(12);
    expect((await readPersistedConfig(dir)).workerCount).toBe(48);

    setWorkerCap("64");
    const restored = await new AesirConfigStore({ dir }).load(true);
    expect(restored.workerCount).toBe(48);
    expect(restored.githubHandle).toBe("unrelated-change");
  });
});

test("explicit workerCount patch sets a new persisted preference under a low env cap", async () => {
  await withSeededConfig(48, async (dir) => {
    setWorkerCap("4");
    const store = new AesirConfigStore({ dir });
    await store.load(true);

    const saved = await store.save({ workerCount: 8 });
    expect(saved.workerCount).toBe(4);
    expect((await readPersistedConfig(dir)).workerCount).toBe(8);

    setWorkerCap("64");
    const reloaded = await new AesirConfigStore({ dir }).load(true);
    expect(reloaded.workerCount).toBe(8);
  });
});

test("explicit workerCount patch is bounded by the intrinsic maximum", async () => {
  await withSeededConfig(48, async (dir) => {
    setWorkerCap("4");
    const store = new AesirConfigStore({ dir });
    await store.load(true);

    const saved = await store.save({ workerCount: 999 });
    expect(saved.workerCount).toBe(4);
    expect((await readPersistedConfig(dir)).workerCount).toBe(64);

    setWorkerCap("64");
    const reloaded = await new AesirConfigStore({ dir }).load(true);
    expect(reloaded.workerCount).toBe(64);
  });
});

test("backup recovery does not silently lose the requested worker count", async () => {
  await withSeededConfig(48, async (dir) => {
    await writeJson(path.join(dir, "config.json.bak"), seededConfig(48));
    await writeFile(path.join(dir, "config.json"), "{corrupt", "utf8");

    setWorkerCap("4");
    const recovered = await new AesirConfigStore({ dir }).load(true);
    expect(recovered.workerCount).toBe(4);
    expect((await readPersistedConfig(dir)).workerCount).toBe(48);

    setWorkerCap("64");
    const reloaded = await new AesirConfigStore({ dir }).load(true);
    expect(reloaded.workerCount).toBe(48);
  });
});

test("hand-edited oversized count stays bounded and effective count follows the cap", async () => {
  await withSeededConfig(999, async (dir) => {
    setWorkerCap("64");
    const capped = await new AesirConfigStore({ dir }).load(true);
    expect(capped.workerCount).toBe(64);

    setWorkerCap(undefined);
    const store = new AesirConfigStore({ dir });
    const loaded = await store.load(true);
    expect(loaded.workerCount).toBe(12);

    await store.save({ githubHandle: "after-bound" });
    expect((await readPersistedConfig(dir)).workerCount).toBe(64);
    expect((await readPersistedConfig(dir)).githubHandle).toBe("after-bound");
  });
});
