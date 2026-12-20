import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { createAesirTransform, type AesirRouterOptions } from "../../src/aesir/router.ts"

const TOKEN = "synthetic-token-for-body-cap-158"
const MAX_DELEGATED_BODY_BYTES = 1024 * 1024
const UNKNOWN_PATH = "/aesir/unknown-body-cap-158"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeOptions(): Promise<AesirRouterOptions> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "aesir-body-cap-158-"))
  tempDirs.push(dataDir)
  return { token: TOKEN, dataDir, uiDir: dataDir, workspace: dataDir, version: "test-158" }
}

function bytes(length: number, fill = 97): Uint8Array {
  return new Uint8Array(length).fill(fill)
}

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]!)
      else controller.close()
    },
  }, { highWaterMark: 0 })
}

async function requestThroughTransform(
  options: AesirRouterOptions,
  stream: ReadableStream<Uint8Array>,
  pathname = UNKNOWN_PATH,
  contentType = "application/octet-stream",
): Promise<Response> {
  const inner = Effect.succeed(HttpServerResponse.empty({ status: 404 }))
  const app = createAesirTransform(options)(inner)
  const init = {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": contentType },
    body: stream,
    duplex: "half" as const,
  }
  const webRequest = new Request(`http://localhost${pathname}`, init)
  const httpRequest = HttpServerRequest.fromWeb(webRequest)
  return Effect.runPromise(
    app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, httpRequest),
      Effect.scoped,
      Effect.map(HttpServerResponse.toWeb),
    ),
  )
}

async function expectRequestTooLarge(response: Response): Promise<void> {
  expect(response.status).toBe(413)
  expect(response.headers.get("content-type")).toContain("application/json")
  await expect(response.json()).resolves.toEqual({ ok: false, error: "request_too_large" })
}

describe("delegated aesir request body byte cap", () => {
  test("delegates a small body below the cap to the controller router", async () => {
    const response = await requestThroughTransform(await makeOptions(), streamOf([bytes(3), bytes(4)]))
    expect(response.status).toBe(404)
  })

  test("delegates a body exactly at the cap", async () => {
    const half = MAX_DELEGATED_BODY_BYTES / 2
    const response = await requestThroughTransform(await makeOptions(), streamOf([bytes(half), bytes(half)]))
    expect(response.status).toBe(404)
  })

  test("preserves JSON bytes across chunks at the exact cap", async () => {
    const encoded = new TextEncoder().encode(JSON.stringify({ instanceId: "fixture-158" }))
    const padded = bytes(MAX_DELEGATED_BODY_BYTES, 32)
    padded.set(encoded)
    const response = await requestThroughTransform(
      await makeOptions(), streamOf([padded.subarray(0, 7), padded.subarray(7)]),
      "/aesir/config", "application/json",
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ instanceId: "fixture-158" })
  })


  test("rejects one oversized chunk with 413", async () => {
    const response = await requestThroughTransform(
      await makeOptions(),
      streamOf([bytes(MAX_DELEGATED_BODY_BYTES + 1)]),
    )
    await expectRequestTooLarge(response)
  })

  test("rejects many individually small chunks whose cumulative size exceeds the cap", async () => {
    const chunks = Array.from({ length: 1025 }, () => bytes(1024))
    const response = await requestThroughTransform(await makeOptions(), streamOf(chunks))
    await expectRequestTooLarge(response)
  })

  test("stops reading the tail after the cumulative cap and cancels the bounded source", async () => {
    const state = { pulls: 0, finalized: false }
    const chunks = [bytes(600_000), bytes(600_000, 98), bytes(16, 99), bytes(16, 100)]
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.pulls < chunks.length) controller.enqueue(chunks[state.pulls++]!)
        else controller.close()
      },
      cancel() {
        state.finalized = true
      },
    }, { highWaterMark: 0 })
    const response = await requestThroughTransform(await makeOptions(), stream)
    await expectRequestTooLarge(response)
    expect(state.pulls).toBe(2)
    expect(state.finalized).toBe(true)
  })
})
