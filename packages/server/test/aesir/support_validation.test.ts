import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { compareKitVersions, parseClientPolicy, POLICY_SCHEMA } from '../../src/aesir/client_policy'
import { ensureKit, safeExtractTarGz, validateKitUrl } from '../../src/aesir/kit_setup'
import { deriveWorkerAgentId, matchesMachinePrefix } from '../../src/aesir/agent_id'
import { resolveProviderSelection } from '../../src/aesir/providers'

const NUL = String.fromCharCode(0)

function octal(n: number, len: number): string {
  return n.toString(8).padStart(len - 1, '0') + NUL
}

function tarHeader(name: string, size: number, typeflag: string): Buffer {
  const h = Buffer.alloc(512)
  h.write(name.slice(0, 99), 0, 'utf8')
  h.write(octal(size, 12), 124)
  h.write(`00000000000${NUL}`, 136)
  h.write('ustar', 257)
  h.write('00', 263)
  h[156] = typeflag.charCodeAt(0)
  for (let i = 148; i < 156; i++) h[i] = 0x20
  let sum = 0
  for (const b of h) sum += b
  h.write(sum.toString(8).padStart(6, '0') + NUL + ' ', 148)
  return h
}

function tarFile(name: string, content: string): Buffer {
  const body = Buffer.from(content, 'utf8')
  const pad = (512 - (body.length % 512)) % 512
  return Buffer.concat([tarHeader(name, body.length, '0'), body, Buffer.alloc(pad)])
}

function tarDir(name: string): Buffer {
  return tarHeader(name, 0, '5')
}

function tarPseudo(typeflag: string, payload: string): Buffer {
  const body = Buffer.from(payload, 'utf8')
  const pad = (512 - (body.length % 512)) % 512
  return Buffer.concat([tarHeader('././@Meta', body.length, typeflag), body, Buffer.alloc(pad)])
}

function tgz(parts: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'aesir-support-validation-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('client policy limit counts UTF-8 bytes, not JavaScript code units', () => {
  const base = { schema: POLICY_SCHEMA, policy_version: '2026-01-01.1', scope: 'global' }
  expect(parseClientPolicy({ ...base, instructions: ['a'.repeat(9000)] })).not.toBeNull()

  const warnings: string[] = []
  const parsed = parseClientPolicy(
    { ...base, instructions: ['é'.repeat(9000)] },
    { onWarning: (msg) => warnings.push(msg) },
  )
  expect(parsed).toBeNull()
  expect(warnings[0] ?? '').toMatch(/oversized/i)
})

test('kit versions compare exact decimal suffixes without Number precision loss', () => {
  expect(compareKitVersions('2026-12-10.9007199254740993', '2026-12-10.9007199254740992')).toBe(1)
  expect(compareKitVersions('2026-12-10.10', '2026-12-10.9')).toBe(1)
  expect(compareKitVersions('2026-12-10.9', '2026-12-10.10')).toBe(-1)
  expect(compareKitVersions('2026-12-10.10', '2026-12-10.10')).toBe(0)
  expect(compareKitVersions('2026-12-11.1', '2026-12-10.99')).toBe(1)
  expect(compareKitVersions('bogus', '2026-12-10.1')).toBe(-1)
})

test('worker machine-prefix matching accepts only numeric -w<n> suffixes', () => {
  const identity = deriveWorkerAgentId({
    providerId: 'openai',
    modelId: 'gpt-4.1',
    hostName: 'box',
    workerIndex: 1,
    instanceId: null,
  })
  expect(identity.agentId).toMatch(/-w1$/)
  expect(identity.agentId.length).toBeLessThanOrEqual(32)
  expect(matchesMachinePrefix(identity.agentId, identity.baseId)).toBe(true)
  expect(matchesMachinePrefix(`${identity.baseId}-w12`, identity.baseId)).toBe(true)
  expect(matchesMachinePrefix(`${identity.baseId}-w1x`, identity.baseId)).toBe(false)
  expect(matchesMachinePrefix(`${identity.baseId}-w`, identity.baseId)).toBe(false)
  expect(matchesMachinePrefix('otherhost-12345678-w1', identity.baseId)).toBe(false)
})

test('provider and kit URL validation rejects URL userinfo', () => {
  expect(() =>
    resolveProviderSelection({
      providerId: 'custom',
      model: 'm',
      customBaseURL: 'https://not-a-real-user:not-a-real-password@api.example/v1',
    }),
  ).toThrow(/credentials/i)

  expect(() =>
    resolveProviderSelection({
      providerId: 'openai',
      model: 'gpt-4.1',
      customBaseURL: 'https://not-a-real-token@api.example/v1',
    }),
  ).toThrow(/credentials/i)

  expect(() =>
    validateKitUrl(
      'https://not-a-real-user:not-a-real-password@coord.example/k.tar.gz',
      'https://coord.example',
    ),
  ).toThrow(/Untrusted/i)

  expect(validateKitUrl('kits/k tar.gz', 'https://coord.example')).toBe(
    'https://coord.example/kits/k%20tar.gz',
  )
})

test('safeExtractTarGz extracts a small valid archive', async () => {
  await withTempDir(async (dir) => {
    const archive = join(dir, 'ok.tar.gz')
    await writeFile(archive, tgz([tarDir('scripts'), tarFile('scripts/a.py', 'print(1)\n')]))
    const out = join(dir, 'ws')
    const result = await safeExtractTarGz(archive, out)
    expect(result.members).toBe(2)
    expect(result.files).toBe(1)
    expect(await readFile(join(out, 'scripts', 'a.py'), 'utf8')).toBe('print(1)\n')
  })
})

test('safeExtractTarGz counts metadata pseudo-entries against member and byte budgets', async () => {
  await withTempDir(async (dir) => {
    const headerBudgetArchive = join(dir, 'meta-headers.tar.gz')
    await writeFile(headerBudgetArchive, tgz(Array.from({ length: 3 }, () => tarPseudo('L', 'a'))))
    await expect(
      safeExtractTarGz(headerBudgetArchive, join(dir, 'ws-headers'), { maxMembers: 2 }),
    ).rejects.toThrow(/member count/i)

    const byteBudgetArchive = join(dir, 'meta-bytes.tar.gz')
    await writeFile(
      byteBudgetArchive,
      tgz(Array.from({ length: 3 }, () => tarPseudo('x', 'x'.repeat(4096)))),
    )
    await expect(
      safeExtractTarGz(byteBudgetArchive, join(dir, 'ws-bytes'), { maxTotalBytes: 8192 }),
    ).rejects.toThrow(/maximum total size/i)
  })
})

test('ensureKit resolves a relative redirect against the effective request URL', async () => {
  await withTempDir(async (dir) => {
    const tarball = tgz([
      tarDir('scripts'),
      tarFile('scripts/nwn2check.py', '# ok\n'),
      tarFile('scripts/nwn2lint.py', '# ok\n'),
    ])
    const sha = createHash('sha256').update(tarball).digest('hex')
    const base = 'https://coord.example'
    const manifest = {
      kit_version: '2026-01-01.1',
      kit_sha256: sha,
      artifacts: [{ name: 'aesir-kit.tar.gz', url: 'kits/aesir-kit.tar.gz', sha256: sha }],
    }
    const seen: string[] = []
    const fetchFn = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      seen.push(url)
      if (url === `${base}/api/v1/kit/latest`) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === `${base}/kits/aesir-kit.tar.gz`) {
        return new Response(null, { status: 302, headers: { location: 'next.tar.gz' } })
      }
      if (url === `${base}/kits/next.tar.gz`) {
        return new Response(Uint8Array.from(tarball), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as typeof fetch

    const ws = join(dir, 'ws')
    const installed = await ensureKit(ws, { baseUrl: base, fetch: fetchFn })
    expect(installed.kit_version).toBe('2026-01-01.1')
    expect(seen).toEqual([
      `${base}/api/v1/kit/latest`,
      `${base}/kits/aesir-kit.tar.gz`,
      `${base}/kits/next.tar.gz`,
    ])
    expect(await readFile(join(ws, 'scripts', 'nwn2check.py'), 'utf8')).toBe('# ok\n')
  })
})
