import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { createProgressGraph } from "../../../aesir-ui/graph.js"

describe("Aesir UI progress graph + account record regressions", () => {
  test("graph.push() handles immediate match jump (<1s) without ReferenceError", () => {
    const prevWindow = (globalThis as Record<string, unknown>).window
    const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
    const prevCaf = (globalThis as Record<string, unknown>).cancelAnimationFrame
    let rafId = 0
    ;(globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({ matches: false }),
    }
    ;(globalThis as Record<string, unknown>).requestAnimationFrame = () => ++rafId
    ;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}

    const drawCalls: string[] = []
    const ctx = {
      clearRect: () => {},
      fillRect: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      closePath: () => {},
      stroke: () => {},
      fill: () => {},
      arc: () => {},
      roundRect: () => {},
      fillText: (t: string) => { drawCalls.push(String(t)) },
      measureText: (t: string) => ({ width: String(t).length * 6 }),
      setTransform: () => {},
      createLinearGradient: () => ({ addColorStop: () => {} }),
      font: "",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineJoin: "round",
      lineCap: "round",
      shadowColor: "",
      shadowBlur: 0,
      textAlign: "left",
      textBaseline: "middle",
    }
    const canvas = {
      width: 600,
      height: 220,
      getContext: () => ctx,
      getBoundingClientRect: () => ({ width: 600, height: 220 }),
    }
    try {
      const g = createProgressGraph(canvas as unknown as HTMLCanvasElement)
      expect(() => {
        g.push({ bytes: 0, functions: 0, checks: 1, running: true })
        // Immediate follow-up push (<1000ms) when a match lands: previously threw
        // ReferenceError: nextBytes is not defined on line 539.
        g.push({ bytes: 351, functions: 1, checks: 2, running: true })
      }).not.toThrow()
      // Force a draw by pausing so draw() renders the latest plotted bytes/funcs.
      g.setRunning(false)
      g.destroy()
      expect(drawCalls.some((t) => t.includes("351 B"))).toBe(true)
      expect(drawCalls.some((t) => t.includes("1 funcs"))).toBe(true)
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWindow
      if (prevRaf === undefined) delete (globalThis as Record<string, unknown>).requestAnimationFrame
      else (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf
      if (prevCaf === undefined) delete (globalThis as Record<string, unknown>).cancelAnimationFrame
      else (globalThis as Record<string, unknown>).cancelAnimationFrame = prevCaf
    }
  })

  test("index.html exposes permanent Account Dashboard link and 0-unlimited session caps", async () => {
    const html = await readFile(join(import.meta.dir, "../../../aesir-ui/index.html"), "utf8")
    expect(html).toContain('id="account-record-bar"')
    expect(html).toContain("https://nwn2.dnd35tools.top/account")
    expect(html).toContain('id="cap-api-calls" class="full-width" min="0" step="1" value="2000"')
    expect(html).toContain('id="cap-matches" class="full-width" min="0" step="1" value="50"')
  })
})
