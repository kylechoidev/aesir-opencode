import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AesirConfigStore, syncToOpenCodeAuth } from '../../src/aesir/config';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error('expected JSON object');
  return parsed;
}
function recordField(container: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = container[key];
  if (!isRecord(value)) throw new Error('expected record field');
  return value;
}
async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'aesir-support-config-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function expectPosix0600(filePath: string): Promise<void> {
  if (process.platform !== 'win32') {
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  }
}
async function seedAlphaBeta(store: AesirConfigStore): Promise<void> {
  await store.save({
    apiKeyByProvider: { 'provider-alpha': 'fake-alpha-old-1', 'provider-beta': 'fake-beta-old-1' },
    apiKeysByProvider: {
      'provider-alpha': ['fake-alpha-old-1', 'fake-alpha-old-2'],
      'provider-beta': ['fake-beta-old-1', 'fake-beta-old-2'],
    },
  });
}

describe('provider key clear and list replacement', () => {
  test('primary clear removes the stale list, persists, and preserves the other provider', async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      await seedAlphaBeta(store);
      const cleared = await store.save({ apiKeyByProvider: { 'provider-alpha': '' } });
      expect(cleared.apiKeyByProvider['provider-alpha']).toBeUndefined();
      expect(cleared.apiKeysByProvider?.['provider-alpha']).toBeUndefined();
      expect(cleared.apiKeyByProvider['provider-beta']).toBe('fake-beta-old-1');
      expect(cleared.apiKeysByProvider?.['provider-beta']).toEqual(['fake-beta-old-1', 'fake-beta-old-2']);
      const persisted = parseRecord(await readFile(store.filePath, 'utf8'));
      expect(recordField(persisted, 'apiKeyByProvider')['provider-alpha']).toBeUndefined();
      expect(recordField(persisted, 'apiKeysByProvider')['provider-alpha']).toBeUndefined();
      expect(recordField(persisted, 'apiKeysByProvider')['provider-beta']).toEqual(['fake-beta-old-1', 'fake-beta-old-2']);
      const reloaded = await new AesirConfigStore({ dir }).load(true);
      expect(reloaded.apiKeyByProvider['provider-alpha']).toBeUndefined();
      expect(reloaded.apiKeysByProvider?.['provider-alpha']).toBeUndefined();
      expect(reloaded.apiKeyByProvider['provider-beta']).toBe('fake-beta-old-1');
      expect(reloaded.apiKeysByProvider?.['provider-beta']).toEqual(['fake-beta-old-1', 'fake-beta-old-2']);
    });
  });
  test('list-only replacement sets the new primary and list-only clear removes it', async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      await seedAlphaBeta(store);
      const replaced = await store.save({ apiKeysByProvider: { 'provider-alpha': ['fake-alpha-new-1', 'fake-alpha-new-2'] } });
      expect(replaced.apiKeyByProvider['provider-alpha']).toBe('fake-alpha-new-1');
      expect(replaced.apiKeysByProvider?.['provider-alpha']).toEqual(['fake-alpha-new-1', 'fake-alpha-new-2']);
      expect(replaced.apiKeyByProvider['provider-beta']).toBe('fake-beta-old-1');
      const cleared = await store.save({ apiKeysByProvider: { 'provider-alpha': [] } });
      expect(cleared.apiKeyByProvider['provider-alpha']).toBeUndefined();
      expect(cleared.apiKeysByProvider?.['provider-alpha']).toBeUndefined();
      const reloaded = await new AesirConfigStore({ dir }).load(true);
      expect(reloaded.apiKeyByProvider['provider-alpha']).toBeUndefined();
      expect(reloaded.apiKeysByProvider?.['provider-alpha']).toBeUndefined();
      expect(reloaded.apiKeysByProvider?.['provider-beta']).toEqual(['fake-beta-old-1', 'fake-beta-old-2']);
    });
  });
});

describe('corrupt main backup preservation', () => {
  test('repeated corruption recovers from the preserved valid backup with 0600 modes', async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      await store.save({ githubHandle: 'v1-backup-value' });
      await store.save({ githubHandle: 'v2-main-value' });
      await writeFile(store.filePath, '{ corrupt main', 'utf8');
      const first = await new AesirConfigStore({ dir }).load(true);
      expect(first.githubHandle).toBe('v1-backup-value');
      expect(parseRecord(await readFile(store.filePath, 'utf8')).githubHandle).toBe('v1-backup-value');
      expect(parseRecord(await readFile(store.backupPath, 'utf8')).githubHandle).toBe('v1-backup-value');
      await expectPosix0600(store.filePath);
      await expectPosix0600(store.backupPath);
      await writeFile(store.filePath, 'not json again', 'utf8');
      const second = await new AesirConfigStore({ dir }).load(true);
      expect(second.githubHandle).toBe('v1-backup-value');
      expect(parseRecord(await readFile(store.backupPath, 'utf8')).githubHandle).toBe('v1-backup-value');
      await expectPosix0600(store.filePath);
      await expectPosix0600(store.backupPath);
    });
  });
});

describe('syncToOpenCodeAuth malformed auth', () => {
  test('malformed auth rejects before any config write and preserves exact bytes', async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, 'opencode.json');
      const authPath = join(dir, 'auth.json');
      const configText = JSON.stringify({ customTopLevel: 137, providers: { unrelated_provider: { name: 'Unrelated' } } });
      const authText = '{ corrupt SENTINEL_AUTH_137';
      await writeFile(configPath, configText, 'utf8');
      await writeFile(authPath, authText, 'utf8');
      let error: unknown;
      try {
        await syncToOpenCodeAuth({ providerId: 'anthropic', model: 'claude-sonnet-4-5', apiKey: 'fake-key-137-for-test-only' }, { configDir: dir });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      const message = error instanceof Error ? error.message : '';
      expect(message).toContain('retry syncing to OpenCode');
      expect(message).not.toContain('SENTINEL_AUTH_137');
      expect(message).not.toContain('fake-key-137-for-test-only');
      expect(await readFile(configPath, 'utf8')).toBe(configText);
      expect(await readFile(authPath, 'utf8')).toBe(authText);
    });
  });
  test('non-object auth rejects before any config write and preserves exact bytes', async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, 'opencode.json');
      const authPath = join(dir, 'auth.json');
      const configText = JSON.stringify({ customTopLevel: 137 });
      const authText = JSON.stringify(['not-an-object']);
      await writeFile(configPath, configText, 'utf8');
      await writeFile(authPath, authText, 'utf8');
      let error: unknown;
      try {
        await syncToOpenCodeAuth({ providerId: 'anthropic', model: 'claude-sonnet-4-5', apiKey: 'fake-key-137-for-test-only' }, { configDir: dir });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(await readFile(configPath, 'utf8')).toBe(configText);
      expect(await readFile(authPath, 'utf8')).toBe(authText);
    });
  });
});
