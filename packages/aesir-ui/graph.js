/* ==========================================================================
   Project Aesir — SETI@home live progress graph
   Canvas 2D, zero dependencies. Headline metric is the gold cumulative
   "Bytes Matched" area curve. Alongside it, a second live series —
   "Live Activity (AI & Compiler Checks)" in glowing teal — shows helper
   activity (steps / checks / api_calls) plus a smooth heartbeat wave
   while helpers are running, so the graph visibly breathes and advances
   every second even before the first 100% byte match lands (reading
   assembly / writing C++ / compiling with VC++ 2005 takes minutes).
   Handles HiDPI + responsive resize.
   Usage:
     import { createProgressGraph } from "./graph.js";
     const g = createProgressGraph(canvas);
     g.push({ bytes, functions, activity, checks, api_calls, steps, running });
     g.setRunning(true);   // start/stop the live heartbeat animation
     g.pulse();            // register a check pulse (vertical teal tick)
     g.reset();            // new session
     g.destroy();          // stop animation + resize listener
   ========================================================================== */

const GOLD = "#d9a441";
const EMERALD = "#34d399";
const TEAL = "#2dd4bf";
const GRID = "rgba(154, 166, 189, 0.12)";
const AXIS = "rgba(154, 166, 189, 0.35)";
const LABEL = "#64708a";
const BG = "#07090f";
export const LIVE_NOTE =
  "Helpers are actively analyzing & compiling functions — bytes climb as each 100% match is verified!";
const WINDOW_MAX_MS = 15 * 60 * 1000;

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

function niceMax(v) {
  if (v <= 1) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / pow;
  const step = n <= 1.5 ? 2 : n <= 3.5 ? 5 : 10;
  return step * pow;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/** Word-wrap `text` into lines fitting `maxW` px at the current ctx font. */
function wrapText(ctx, text, maxW) {
  const words = text.split(" ");
  const lines = [];
  let line = "";
  for (const w of words) {
    const trial = line ? `${line} ${w}` : w;
    if (line && ctx.measureText(trial).width > maxW) {
      lines.push(line);
      line = w;
    } else {
      line = trial;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Create a live progress graph bound to a <canvas>.
 * @param {HTMLCanvasElement} canvas
 * @param {object} [opts]
 * @param {number} [opts.maxPoints=1200]  points kept per series (ring buffer)
 * @param {number} [opts.minWindowMs=60000]  initial x-axis window (1 min)
 * @returns {{ push(p:object):void, setRunning(v:boolean):void, pulse(s?:number):void,
 *             reset():void, destroy():void }}
 */
export function createProgressGraph(canvas, opts = {}) {
  if (!canvas || typeof canvas.getContext !== "function") {
    throw new TypeError("createProgressGraph: expected a <canvas> element");
  }
  const maxPoints = Math.max(10, opts.maxPoints ?? 1200);
  const minWindowMs = Math.max(1000, opts.minWindowMs ?? 60_000);
  const ctx = canvas.getContext("2d");
  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let t0 = performance.now();
  const bytesSeries = [];     // { t, v } cumulative bytes matched (headline)
  const funcsSeries = [];     // { t, v } cumulative functions matched
  const activitySeries = [];  // { t, v } cumulative checks/activity score
  const pulses = [];          // { t, s } recent check pulses (vertical ticks)
  let lastBytes = 0;
  let lastFuncs = 0;
  let lastActivity = 0;
  let lastChecks = 0;
  let lastApiCalls = 0;
  let lastSteps = 0;
  let running = false;
  let raf = 0;
  let loopRaf = 0;
  let looping = false;
  let destroyed = false;
  let lastPointAt = 0;

  function trim(series, tStart) {
    while (series.length > maxPoints) series.shift();
    if (tStart !== undefined) {
      while (series.length > 1 && series[0].t < tStart) series.shift();
    }
  }

  function appendPoint(t) {
    bytesSeries.push({ t, v: lastBytes });
    funcsSeries.push({ t, v: lastFuncs });
    activitySeries.push({ t, v: lastActivity });
    lastPointAt = t;
    trim(bytesSeries);
    trim(funcsSeries);
    trim(activitySeries);
  }

  function addPulse(s = 0.7) {
    pulses.push({ t: performance.now(), s: clamp(Number(s) || 0.7, 0.15, 1) });
    while (pulses.length > 60) pulses.shift();
  }

  function draw() {
    if (destroyed) return;
    const rect = canvas.getBoundingClientRect();
    const W = Math.max(1, rect.width);
    const H = Math.max(1, rect.height);
    const padL = 44, padR = 12, padT = 14, padB = 26;
    const plotW = Math.max(10, W - padL - padR);
    const plotH = Math.max(10, H - padT - padB);
    const plotBottom = padT + plotH;
    const plotRight = padL + plotW;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);

    const now = performance.now();
    const span = Math.min(
      WINDOW_MAX_MS,
      Math.max(minWindowMs, now - t0 + 4000),
    );
    const tStart = Math.max(t0, now - span);
    // Prune points that slid out of the (capped) window.
    trim(bytesSeries, tStart);
    trim(funcsSeries, tStart);
    trim(activitySeries, tStart);

    let maxBytes = lastBytes;
    for (const p of bytesSeries) if (p.v > maxBytes) maxBytes = p.v;
    let maxFuncs = lastFuncs;
    for (const p of funcsSeries) if (p.v > maxFuncs) maxFuncs = p.v;
    let maxActivity = lastActivity;
    for (const p of activitySeries) if (p.v > maxActivity) maxActivity = p.v;
    const yMaxB = niceMax(maxBytes);
    const yMaxF = niceMax(maxFuncs);
    const yMaxA = niceMax(maxActivity);

    const x = (t) => padL + ((t - tStart) / span) * plotW;
    const yB = (v) => plotBottom - (v / yMaxB) * plotH;
    const yF = (v) => plotBottom - (v / yMaxF) * plotH;
    const yA = (v) => plotBottom - (v / yMaxA) * plotH;

    // Live Activity wave height (fraction of plot height, from bottom):
    // baseline heartbeat + cumulative-activity level + check-pulse bumps.
    const activityNorm = lastActivity > 0 ? clamp(lastActivity / yMaxA, 0, 1) : 0;
    const waveFrac = (t) => {
      let f =
        0.1 +
        activityNorm * 0.24 +
        0.035 * Math.sin(t / 620) +
        0.02 * Math.sin(t / 210 + 1.3);
      for (const p of pulses) {
        const dt = t - p.t;
        const sigma = 2800;
        f += p.s * 0.16 * Math.exp(-(dt * dt) / (2 * sigma * sigma));
      }
      return clamp(f, 0.03, 0.82);
    };
    const waveY = (t) => plotBottom - waveFrac(t) * plotH;

    // Gridlines (4 horizontal) + left labels (bytes) + bottom labels (time)
    ctx.font = "10px ui-monospace, Menlo, Consolas, monospace";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i += 1) {
      const frac = i / 4;
      const gy = plotBottom - frac * plotH;
      ctx.strokeStyle = GRID;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, gy);
      ctx.lineTo(plotRight, gy);
      ctx.stroke();
      ctx.fillStyle = LABEL;
      ctx.textAlign = "right";
      ctx.fillText(compact(frac * yMaxB), padL - 6, gy);
    }

    // Axes
    ctx.strokeStyle = AXIS;
    ctx.beginPath();
    ctx.moveTo(padL, padT);
    ctx.lineTo(padL, plotBottom);
    ctx.lineTo(plotRight, plotBottom);
    ctx.stroke();

    // X labels: elapsed ticks across the window
    ctx.textAlign = "center";
    ctx.fillStyle = LABEL;
    for (let i = 0; i <= 4; i += 1) {
      const t = tStart + (span * i) / 4;
      ctx.fillText(elapsedLabel(t - t0), padL + (plotW * i) / 4, plotBottom + 14);
    }

    const hasData =
      bytesSeries.length > 0 || funcsSeries.length > 0 || activitySeries.length > 0;

    // Subtle vertical check pulses from recent steps / checks / api_calls.
    if (hasData) {
      for (const p of pulses) {
        const age = now - p.t;
        if (age < 0 || age > 6000) continue;
        const fade = Math.exp(-age / 3000);
        const px = x(p.t);
        if (px < padL || px > plotRight) continue;
        const ph = plotH * (0.22 + 0.34 * p.s) * fade;
        const grad = ctx.createLinearGradient(0, plotBottom, 0, plotBottom - ph);
        grad.addColorStop(0, `rgba(45,212,191,${(0.5 * fade).toFixed(3)})`);
        grad.addColorStop(1, "rgba(45,212,191,0)");
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(px, plotBottom);
        ctx.lineTo(px, plotBottom - ph);
        ctx.stroke();
      }
    }

    const drawSeries = (series, yOf, color, glowColor, endLabel, { pulseEnd = false, labelLift = 12 } = {}) => {
      if (series.length === 0) return;
      // Area fill under the line
      ctx.beginPath();
      ctx.moveTo(x(series[0].t), plotBottom);
      for (const p of series) ctx.lineTo(x(p.t), yOf(p.v));
      ctx.lineTo(x(series[series.length - 1].t), plotBottom);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, padT, 0, plotBottom);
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

      // End dot (pulsing while helpers are running) + value label
      const last = series[series.length - 1];
      const lx = x(last.t);
      const ly = yOf(last.v);
      const r = pulseEnd && running ? 3.5 + 1.3 * (0.5 + 0.5 * Math.sin(now / 300)) : 3.5;
      ctx.beginPath();
      ctx.arc(lx, ly, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      if (endLabel) {
        ctx.font = "bold 11px ui-monospace, Menlo, Consolas, monospace";
        ctx.fillStyle = color;
        // Early in a session the last point sits near the left edge; draw the
        // label to its right there so it never clips off the plot.
        if (lx > padL + 110) {
          ctx.textAlign = "right";
          ctx.fillText(endLabel, Math.min(W - 4, lx - 2), Math.max(padT + 8, ly - labelLift));
        } else {
          ctx.textAlign = "left";
          ctx.fillText(endLabel, lx + 8, Math.max(padT + 8, ly - labelLift));
        }
        ctx.font = "10px ui-monospace, Menlo, Consolas, monospace";
      }
    };

    // Headline metric first: gold Bytes Matched cumulative area curve.
    drawSeries(bytesSeries, yB, GOLD, "rgba(217,164,65,0.22)", hasData ? formatBytes(lastBytes) : "", { pulseEnd: true });
    // Functions matched (emerald), as before.
    drawSeries(funcsSeries, yF, EMERALD, "rgba(52,211,153,0.18)", hasData ? `${lastFuncs} funcs` : "", {
      labelLift: lastBytes === 0 && lastFuncs === 0 ? 27 : 12,
    });
    // Cumulative Live Activity (teal), driven by checks / steps / api_calls.
    if (lastActivity > 0) {
      drawSeries(activitySeries, yA, TEAL, "rgba(45,212,191,0.14)", `${lastActivity} checks`);
    }

    // Animated Live Activity heartbeat wave — visible whenever helpers run,
    // even before any check has landed (activity advances across time).
    // Drawn only over recorded time (first point → now), never into the
    // future part of the initial 1-minute window.
    if (running && hasData) {
      const firstT = bytesSeries.length
        ? bytesSeries[0].t
        : activitySeries.length
          ? activitySeries[0].t
          : now;
      const waveStartT = Math.max(tStart, firstT);
      const waveEndT = Math.min(now, tStart + span);
      const xEnd = x(waveEndT);
      if (waveEndT > waveStartT) {
        ctx.beginPath();
        const stepPx = 6;
        let firstPx = true;
        for (let px = x(waveStartT); px <= xEnd; px += stepPx) {
          const t = tStart + ((px - padL) / plotW) * span;
          const py = waveY(t);
          if (firstPx) { ctx.moveTo(px, py); firstPx = false; }
          else ctx.lineTo(px, py);
        }
        ctx.lineTo(xEnd, waveY(waveEndT));
        ctx.strokeStyle = TEAL;
        ctx.lineWidth = 2;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.shadowColor = TEAL;
        ctx.shadowBlur = 10;
        ctx.stroke();
        ctx.shadowBlur = 0;

        // Soft moving scanline at the live (right) edge of the curve + pulse dot.
        const scan = ctx.createLinearGradient(xEnd - 22, 0, xEnd, 0);
        scan.addColorStop(0, "rgba(45,212,191,0)");
        scan.addColorStop(1, "rgba(45,212,191,0.20)");
        ctx.fillStyle = scan;
        ctx.fillRect(xEnd - 22, padT, 22, plotH);
        ctx.strokeStyle = "rgba(45,212,191,0.55)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(xEnd, padT);
        ctx.lineTo(xEnd, plotBottom);
        ctx.stroke();
        const wr = 3.2 + 1.4 * (0.5 + 0.5 * Math.sin(now / 260));
        ctx.beginPath();
        ctx.arc(xEnd - 1, waveY(waveEndT), wr, 0, Math.PI * 2);
        ctx.fillStyle = TEAL;
        ctx.shadowColor = TEAL;
        ctx.shadowBlur = 12;
        ctx.fill();
        ctx.shadowBlur = 0;
      }
    }

    // Canvas legend (mirrors the HTML legend above the graph).
    if ((running || lastActivity > 0 || hasData) && plotW >= 480) {
      const lx = padL + 8;
      let ly = padT + 10;
      ctx.font = "bold 10px ui-monospace, Menlo, Consolas, monospace";
      ctx.textAlign = "left";
      ctx.fillStyle = "rgba(7,9,15,0.62)";
      ctx.fillRect(lx - 6, ly - 32, 258, 44);
      ctx.strokeStyle = GOLD;
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(lx, ly - 20); ctx.lineTo(lx + 16, ly - 20); ctx.stroke();
      ctx.fillStyle = GOLD;
      ctx.fillText("Bytes Matched", lx + 22, ly - 20);
      ctx.strokeStyle = TEAL;
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lx + 16, ly); ctx.stroke();
      ctx.fillStyle = TEAL;
      ctx.fillText("Live Activity (AI & Compiler Checks)", lx + 22, ly);
      ctx.font = "10px ui-monospace, Menlo, Consolas, monospace";
    }

    // Reassuring overlay while helpers work but no byte match has landed.
    if (running && lastBytes === 0 && pulseShown()) {
      ctx.font = "11px system-ui, sans-serif";
      const maxW = Math.max(60, plotW - 36);
      const lines = wrapText(ctx, LIVE_NOTE, maxW);
      const lineH = 15;
      const textW = Math.max(...lines.map((ln) => ctx.measureText(ln).width));
      const boxW = Math.min(plotW - 12, textW + 28);
      const boxH = lines.length * lineH + 16;
      const bx = padL + (plotW - boxW) / 2;
      // Sit below the canvas legend (when shown) so the two never overlap.
      const by = padT + (plotW >= 480 ? 52 : 8);
      ctx.fillStyle = "rgba(7,23,20,0.85)";
      ctx.strokeStyle = "rgba(45,212,191,0.5)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(bx, by, boxW, boxH, 10);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#7ef0d4";
      ctx.textAlign = "center";
      lines.forEach((ln, i) => {
        ctx.fillText(ln, bx + boxW / 2, by + 14 + i * lineH);
      });
    }

    // Empty state (never while running — heartbeat wave replaces it).
    if (!hasData && !running) {
      ctx.fillStyle = LABEL;
      ctx.font = "13px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Press Start Helping — your live progress will glow here", padL + plotW / 2, padT + plotH / 2);
    }
  }

  // The overlay note shows whenever helpers run with zero bytes so far.
  function pulseShown() {
    return running && lastBytes === 0;
  }

  function schedule() {
    if (raf || looping) return;
    raf = requestAnimationFrame(() => { raf = 0; draw(); });
  }

  function loopTick() {
    if (destroyed || !running) { looping = false; loopRaf = 0; return; }
    const now = performance.now();
    // Heartbeat point every second so time visibly advances while running.
    if (now - lastPointAt >= 1000) appendPoint(now);
    draw();
    loopRaf = requestAnimationFrame(loopTick);
  }

  function startLoop() {
    if (looping || destroyed || reducedMotion) return;
    looping = true;
    loopRaf = requestAnimationFrame(loopTick);
  }

  function stopLoop() {
    looping = false;
    if (loopRaf) cancelAnimationFrame(loopRaf);
    loopRaf = 0;
  }

  function setRunning(v) {
    if (destroyed) return;
    const next = Boolean(v);
    if (next === running) {
      if (next) startLoop();
      return;
    }
    running = next;
    if (running) {
      if (bytesSeries.length === 0) appendPoint(performance.now());
      startLoop();
    } else {
      stopLoop();
    }
    draw();
  }

  function pulse(strength = 0.7) {
    if (destroyed) return;
    addPulse(strength);
    if (running) {
      startLoop();
      if (reducedMotion) schedule();
    } else {
      schedule();
    }
  }

  function push(point = {}) {
    if (destroyed) return;
    const now = performance.now();
    const prevBytes = lastBytes;
    const prevFuncs = lastFuncs;
    if (typeof point.bytes === "number" && Number.isFinite(point.bytes)) lastBytes = Math.max(0, point.bytes);
    if (typeof point.functions === "number" && Number.isFinite(point.functions)) lastFuncs = Math.max(0, point.functions);

    const prevActivity = lastActivity;
    let nextActivity = lastActivity;
    if (typeof point.activity === "number" && Number.isFinite(point.activity)) {
      nextActivity = Math.max(0, point.activity);
    } else if (
      typeof point.checks === "number" ||
      typeof point.api_calls === "number" ||
      typeof point.apiCalls === "number" ||
      typeof point.steps === "number"
    ) {
      if (typeof point.checks === "number" && Number.isFinite(point.checks)) lastChecks = Math.max(0, point.checks);
      const api = typeof point.api_calls === "number" ? point.api_calls : point.apiCalls;
      if (typeof api === "number" && Number.isFinite(api)) lastApiCalls = Math.max(0, api);
      if (typeof point.steps === "number" && Number.isFinite(point.steps)) lastSteps = Math.max(0, point.steps);
      nextActivity = lastChecks + lastApiCalls + lastSteps;
    }
    // Keep hint counters in sync when activity is supplied directly too.
    if (typeof point.checks === "number" && Number.isFinite(point.checks)) lastChecks = Math.max(0, point.checks);
    const apiHint = typeof point.api_calls === "number" ? point.api_calls : point.apiCalls;
    if (typeof apiHint === "number" && Number.isFinite(apiHint)) lastApiCalls = Math.max(0, apiHint);
    if (typeof point.steps === "number" && Number.isFinite(point.steps)) lastSteps = Math.max(0, point.steps);
    lastActivity = Math.max(lastActivity, nextActivity);
    if (lastActivity > prevActivity) {
      addPulse(clamp(0.35 + (lastActivity - prevActivity) * 0.2, 0.15, 1));
    }

    if (point.running !== undefined) {
      const was = running;
      running = Boolean(point.running);
      if (running && !was) startLoop();
      if (!running && was) stopLoop();
    }

    // Throttle high-frequency SSE pushes so the 1200-point buffer covers long
    // sessions smoothly without blanking the left side of the plot.
    if (lastPointAt === 0 || now - lastPointAt >= 1000 || lastBytes > prevBytes || lastFuncs > prevFuncs) {
      appendPoint(now);
    }
    if (running) {
      startLoop();
      if (reducedMotion) schedule();
    } else {
      schedule();
    }
  }

  function reset() {
    t0 = performance.now();
    bytesSeries.length = 0;
    funcsSeries.length = 0;
    activitySeries.length = 0;
    pulses.length = 0;
    lastBytes = 0;
    lastFuncs = 0;
    lastActivity = 0;
    lastChecks = 0;
    lastApiCalls = 0;
    lastSteps = 0;
    lastPointAt = 0;
    if (running) {
      appendPoint(performance.now());
      startLoop();
    }
    draw();
  }

  function resize() {
    if (destroyed) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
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

  function destroy() {
    destroyed = true;
    stopLoop();
    clearTimeout(resizeTimer);
    resizeTimer = 0;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    window.removeEventListener("resize", onResize);
    if (ro) ro.disconnect();
  }

  resize();
  return { push, reset, destroy, setRunning, pulse, noteCheck: pulse };
}
