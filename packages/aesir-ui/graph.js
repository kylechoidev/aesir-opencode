/* ==========================================================================
   Project Aesir — SETI@home live progress graph
   Canvas 2D, zero dependencies. Two glowing cumulative lines:
   bytes matched (warm gold) and functions matched (emerald), plotted
   against session time. Handles HiDPI + responsive resize.
   Usage:
     import { createProgressGraph } from "./graph.js";
     const g = createProgressGraph(canvas);
     g.push({ bytes, functions });   // updates series, redraws
     g.reset();                      // new session
     g.destroy();                    // remove resize listener
   ========================================================================== */

const GOLD = "#d9a441";
const GOLD_BRIGHT = "#ebc06c";
const EMERALD = "#34d399";
const GRID = "rgba(154, 166, 189, 0.12)";
const AXIS = "rgba(154, 166, 189, 0.35)";
const LABEL = "#64708a";
const BG = "#07090f";

/** Human-friendly byte counts: 1234 → "1.2 KB". */
export function formatBytes(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v < 1024) return `${Math.round(v)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i += 1; }
  return `${x >= 100 ? Math.round(x) : x.toFixed(1)} ${units[i]}`;
}

/** Compact axis number: 12000 → "12k". */
function compact(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(v));
}

/** Format elapsed ms as m:ss (or h:mm:ss past an hour). */
function elapsedLabel(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Create a live progress graph bound to a <canvas>.
 * @param {HTMLCanvasElement} canvas
 * @param {object} [opts]
 * @param {number} [opts.maxPoints=600]  points kept per series (ring buffer)
 * @param {number} [opts.minWindowMs=60000]  initial x-axis window (1 min)
 * @returns {{ push(p:{bytes?:number,functions?:number}):void, reset():void, destroy():void }}
 */
export function createProgressGraph(canvas, opts = {}) {
  if (!canvas || typeof canvas.getContext !== "function") {
    throw new TypeError("createProgressGraph: expected a <canvas> element");
  }
  const maxPoints = Math.max(10, opts.maxPoints ?? 600);
  const minWindowMs = Math.max(1000, opts.minWindowMs ?? 60_000);
  const ctx = canvas.getContext("2d");

  let t0 = performance.now();
  const bytesSeries = [];     // { t, v }
  const funcsSeries = [];     // { t, v }
  let lastBytes = 0;
  let lastFuncs = 0;
  let raf = 0;
  let destroyed = false;

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }

  function draw() {
    if (destroyed) return;
    const rect = canvas.getBoundingClientRect();
    const W = Math.max(1, rect.width);
    const H = Math.max(1, rect.height);
    const padL = 44, padR = 12, padT = 14, padB = 26;
    const plotW = Math.max(10, W - padL - padR);
    const plotH = Math.max(10, H - padT - padB);

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);

    const now = performance.now();
    const span = Math.max(minWindowMs, now - t0 + 4000);
    const tStart = now - span;

    const maxBytes = Math.max(1, ...bytesSeries.map((p) => p.v), lastBytes);
    const maxFuncs = Math.max(1, ...funcsSeries.map((p) => p.v), lastFuncs);
    // Two independent axes on one plot would lie; instead each line is
    // normalised to its own max but the axis labels show real values for
    // bytes (left). Functions max is annotated at the line end.
    const niceMax = (v) => {
      if (v <= 1) return 1;
      const pow = Math.pow(10, Math.floor(Math.log10(v)));
      const n = v / pow;
      const step = n <= 1.5 ? 2 : n <= 3.5 ? 5 : 10;
      return step * pow;
    };
    const yMaxB = niceMax(maxBytes);
    const yMaxF = niceMax(maxFuncs);

    const x = (t) => padL + ((t - tStart) / span) * plotW;
    const yB = (v) => padT + plotH - (v / yMaxB) * plotH;
    const yF = (v) => padT + plotH - (v / yMaxF) * plotH;

    // Gridlines (4 horizontal) + left labels (bytes) + bottom labels (time)
    ctx.font = "10px ui-monospace, Menlo, Consolas, monospace";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i += 1) {
      const frac = i / 4;
      const gy = padT + plotH - frac * plotH;
      ctx.strokeStyle = GRID;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, gy);
      ctx.lineTo(padL + plotW, gy);
      ctx.stroke();
      ctx.fillStyle = LABEL;
      ctx.textAlign = "right";
      ctx.fillText(compact(frac * yMaxB), padL - 6, gy);
    }

    // Axes
    ctx.strokeStyle = AXIS;
    ctx.beginPath();
    ctx.moveTo(padL, padT);
    ctx.lineTo(padL, padT + plotH);
    ctx.lineTo(padL + plotW, padT + plotH);
    ctx.stroke();

    // X labels: now, and ticks at 1/4, 1/2, 3/4 of the window
    ctx.textAlign = "center";
    ctx.fillStyle = LABEL;
    for (let i = 0; i <= 4; i += 1) {
      const t = tStart + (span * i) / 4;
      const gx = padL + (plotW * i) / 4;
      ctx.fillText(elapsedLabel(t - t0), gx, padT + plotH + 14);
    }

    const drawSeries = (series, yOf, color, glowColor, endLabel) => {
      if (series.length === 0) return;
      // Area fill under the line
      ctx.beginPath();
      ctx.moveTo(x(series[0].t), padT + plotH);
      for (const p of series) ctx.lineTo(x(p.t), yOf(p.v));
      ctx.lineTo(x(series[series.length - 1].t), padT + plotH);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      grad.addColorStop(0, glowColor);
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
      ctx.fill();

      // Glowing line (shadowBlur for the SETI@home neon feel)
      ctx.beginPath();
      ctx.moveTo(x(series[0].t), yOf(series[0].v));
      for (const p of series) ctx.lineTo(x(p.t), yOf(p.v));
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.shadowColor = color;
      ctx.shadowBlur = 8;
      ctx.stroke();
      ctx.shadowBlur = 0;

      // End dot + value label
      const last = series[series.length - 1];
      const lx = x(last.t);
      const ly = yOf(last.v);
      ctx.beginPath();
      ctx.arc(lx, ly, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.font = "bold 11px ui-monospace, Menlo, Consolas, monospace";
      ctx.fillStyle = color;
      ctx.textAlign = "right";
      ctx.fillText(endLabel, Math.min(W - 4, lx - 2), Math.max(padT + 8, ly - 12));
      ctx.font = "10px ui-monospace, Menlo, Consolas, monospace";
    };

    drawSeries(bytesSeries, yB, GOLD, "rgba(217,164,65,0.22)", formatBytes(lastBytes));
    drawSeries(funcsSeries, yF, EMERALD, "rgba(52,211,153,0.18)", `${lastFuncs} funcs`);

    // Empty state
    if (bytesSeries.length === 0 && funcsSeries.length === 0) {
      ctx.fillStyle = LABEL;
      ctx.font = "13px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Press Start Helping — your live progress will glow here", padL + plotW / 2, padT + plotH / 2);
    }
  }

  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; draw(); });
  }

  function push(point = {}) {
    if (destroyed) return;
    const now = performance.now();
    if (typeof point.bytes === "number" && Number.isFinite(point.bytes)) lastBytes = Math.max(0, point.bytes);
    if (typeof point.functions === "number" && Number.isFinite(point.functions)) lastFuncs = Math.max(0, point.functions);
    // Always record both so the lines stay time-aligned.
    bytesSeries.push({ t: now, v: lastBytes });
    funcsSeries.push({ t: now, v: lastFuncs });
    if (bytesSeries.length > maxPoints) bytesSeries.shift();
    if (funcsSeries.length > maxPoints) funcsSeries.shift();
    schedule();
  }

  function reset() {
    t0 = performance.now();
    bytesSeries.length = 0;
    funcsSeries.length = 0;
    lastBytes = 0;
    lastFuncs = 0;
    draw();
  }

  function destroy() {
    destroyed = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    window.removeEventListener("resize", onResize);
  }

  let resizeTimer = 0;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resize, 120);
  }

  window.addEventListener("resize", onResize);
  // Observe container changes too (WebView2 window drags, card reflow).
  const ro = typeof ResizeObserver !== "undefined"
    ? new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(resize, 60); })
    : null;
  if (ro) ro.observe(canvas);

  const origDestroy = destroy;
  destroy = function destroyWithObserver() {
    if (ro) ro.disconnect();
    origDestroy();
  };

  resize();
  return { push, reset, destroy };
}
