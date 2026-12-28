#!/usr/bin/env node
/**
 * End-to-end black-box audiovisual render verification matrix (7 orthogonal dimensions).
 *
 * Synthesizes minimal temporary media on demand with FFmpeg, executes real Hypit production
 * delivery paths (`ApplicationHost` -> `ProjectHost` -> `NleDeliveryService` -> `LocalRenderRuntime`),
 * and verifies observable output media facts + deterministic runtime execution invariants across
 * seven orthogonal dimensions:
 *   1. ingest    — remux, Tier A transcode, canonical bigint clocks, 10-bit HDR/Log & long-GOP proxy trigger
 *   2. decode    — WebCodecs pool, multi-track loop reuse, B-frame reverse, multi-stsd & long-GOP L1 bound
 *   3. geometry  — leaves & client bundles, 2.5D/3D depth AOV, samplers/compute/WGSL fail-loud & declarative DAG
 *   4. spacetime — optical flow, pixel motion blur, rotary Shutter (+ subtree folding), echo, feedback & sequential state
 *   5. color     — 3-way Reference Oracle, linear-srgb/Filmic/AgX/dither, linear optics, 3D LUT, data ports & Display P3
 *   6. audio     — zero-Chromium audio-only + stems, nested buses, sample-accurate hold, pitch, routing & B-frame A-V sync
 *   7. delivery  — Smart Render, segment splice, 10-bit/alpha masters, Studio Worker OPFS & GPU hibernation lease arbitration
 *
 * Flags:
 *   --require-hw           Fail if hardware GPU/encoder/decoder acceleration is not active (for real GPU machines/runners).
 *   --backend <mode>       Select explicit compositor backend: `auto` (default), `webgpu`, or `webgl2`.
 *   --parity               Run WebGPU vs WebGL 2 pixel-parity checks across 2D, 3D depth, 10-bit/16-bit, and optical flow.
 *   --dim <filter>         Run only matching dimension(s) or `dim.check` sub-check(s) (repeatable or comma-separated;
 *                          also accepts --case / --only / --filter aliases).
 *   --list                 Print all orthogonal dimensions and their sub-checks without running FFmpeg or Chromium.
 */
import { appendFile } from "node:fs/promises";
import { openVerifyHarness } from "./verify-render/harness.mjs";
import { runDualBackendParity } from "./verify-render/parity.mjs";
import { DIMENSION as INGEST_DIM, runIngestDimension } from "./verify-render/ingest.mjs";
import { DIMENSION as DECODE_DIM, runDecodeDimension } from "./verify-render/decode.mjs";
import { DIMENSION as GEOMETRY_DIM, runGeometryDimension } from "./verify-render/geometry.mjs";
import { DIMENSION as SPACETIME_DIM, runSpacetimeDimension } from "./verify-render/spacetime.mjs";
import { DIMENSION as COLOR_DIM, runColorDimension } from "./verify-render/color.mjs";
import { DIMENSION as AUDIO_DIM, runAudioDimension } from "./verify-render/audio.mjs";
import { DIMENSION as DELIVERY_DIM, runDeliveryDimension } from "./verify-render/delivery.mjs";

const DIMENSION_CATALOG = [
  { ...INGEST_DIM, file: "ingest.mjs", run: runIngestDimension },
  { ...DECODE_DIM, file: "decode.mjs", run: runDecodeDimension },
  { ...GEOMETRY_DIM, file: "geometry.mjs", run: runGeometryDimension },
  { ...SPACETIME_DIM, file: "spacetime.mjs", run: runSpacetimeDimension },
  { ...COLOR_DIM, file: "color.mjs", run: runColorDimension },
  { ...AUDIO_DIM, file: "audio.mjs", run: runAudioDimension },
  { ...DELIVERY_DIM, file: "delivery.mjs", run: runDeliveryDimension },
];

const argv = process.argv.slice(2);
const requireHw = argv.includes("--require-hw");
const listOnly = argv.includes("--list");
const runParity = argv.includes("--parity");
let backend = process.env.HYPIT_RENDER_BACKEND?.trim().toLowerCase() || "auto";

if (listOnly) {
  for (const dim of DIMENSION_CATALOG) {
    console.log(`${dim.id} — ${dim.title}`);
    for (const check of dim.checks) {
      console.log(`  ${dim.id}.${check}`);
    }
  }
  process.exit(0);
}

const filters = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--dim" || arg === "--case" || arg === "--only" || arg === "--filter") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value after ${arg}. Example: --dim decode or --dim ingest,delivery.gpu-hibernation`);
    }
    filters.push(...next.split(",").map(s => s.trim()).filter(Boolean));
    i += 1;
  } else if (
    arg.startsWith("--dim=")
    || arg.startsWith("--case=")
    || arg.startsWith("--only=")
    || arg.startsWith("--filter=")
  ) {
    const val = arg.slice(arg.indexOf("=") + 1);
    filters.push(...val.split(",").map(s => s.trim()).filter(Boolean));
  } else if (arg === "--backend") {
    const next = argv[i + 1];
    if (next !== "auto" && next !== "webgpu" && next !== "webgl2") {
      throw new Error(`Invalid --backend value "${next}". Expected auto, webgpu, or webgl2.`);
    }
    backend = next;
    i += 1;
  } else if (arg.startsWith("--backend=")) {
    const val = arg.slice("--backend=".length).trim().toLowerCase();
    if (val !== "auto" && val !== "webgpu" && val !== "webgl2") {
      throw new Error(`Invalid --backend value "${val}". Expected auto, webgpu, or webgl2.`);
    }
    backend = val;
  } else if (arg !== "--require-hw" && arg !== "--parity") {
    throw new Error(`Unknown flag "${arg}". Supported flags: --require-hw, --backend <auto|webgpu|webgl2>, --parity, --dim <filter>, --list`);
  }
}

if (runParity && filters.length === 0 && !argv.some(a => a === "--backend" || a.startsWith("--backend="))) {
  await runDualBackendParity();
  process.exit(0);
}

process.env.HYPIT_RENDER_BACKEND = backend;

const isFiltered = filters.length > 0;
function matchesAnyCheck(dim, token) {
  const t = token.toLowerCase();
  if (dim.id.toLowerCase() === t || dim.id.toLowerCase().includes(t)) return true;
  return dim.checks.some(c => {
    const full = `${dim.id}.${c}`.toLowerCase();
    return full === t || full.includes(t) || c.toLowerCase().includes(t);
  });
}

const selectedDimensions = [];
if (!isFiltered) {
  selectedDimensions.push(...DIMENSION_CATALOG);
} else {
  const unmatched = [];
  const seen = new Set();
  for (const token of filters) {
    let matched = false;
    for (const dim of DIMENSION_CATALOG) {
      if (matchesAnyCheck(dim, token)) {
        matched = true;
        if (!seen.has(dim.id)) {
          seen.add(dim.id);
          selectedDimensions.push(dim);
        }
      }
    }
    if (!matched) unmatched.push(token);
  }
  if (unmatched.length > 0) {
    throw new Error(`No render verification dimension or check matched: ${unmatched.join(", ")}. Run with --list to see all dimensions.`);
  }
  console.log(`[filter] Selected ${selectedDimensions.length} dimension(s): ${selectedDimensions.map(d => d.id).join(", ")}`);
}

const ctx = await openVerifyHarness({ requireHw, backend, checkFilters: filters });
try {
  console.log(`[1/3] Running ${selectedDimensions.length}-dimension orthogonal black-box render verification matrix (backend=${backend})...`);
  for (const dim of selectedDimensions) {
    console.log(`\n[dim:${dim.id}] ${dim.title}`);
    await dim.run(ctx);
  }

  console.log("\n[2/3] Verifying ApplicationHost unregisterProject orphan cache cleanup...");
  await ctx.verifyOrphanCacheCleanup();

  console.log("[3/3] Reporting matrix summary...");
  const header = "| Check | Frames | Wall | FPS | Encoder | Dec | decMs | rndMs | encMs | Resets | Surf | LeafRast | Static |";
  const sep = "| --- | ---: | ---: | ---: | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |";
  const rows = ctx.results.map(r =>
    `| ${r.name} | ${r.frames} | ${(r.wallMs / 1000).toFixed(2)}s | ${r.fps} | ${r.encoder} | ${r.decMode} | ${r.decodeMs} | ${r.renderMs} | ${r.encodeMs} | ${r.resets} | ${r.surf} | ${r.leafRast} | ${r.staticReuse} |`,
  );
  const finalWarmStats = ctx.renderRuntime.warmWorkerStats();
  const observedBackend = ctx.renderRuntime.warmWorker?.gpuInfo?.backend ?? backend;
  const markdown = [
    `### Hypit Render Matrix (${process.platform}/${process.arch} · backend=${observedBackend}) — Warm Worker: ${finalWarmStats.launches} launch, ${finalWarmStats.reuses} reuses`,
    "",
    header,
    sep,
    ...rows,
    "",
  ].join("\n");
  console.log("\n" + markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown + "\n", "utf8");
  }
  console.log(
    isFiltered
      ? `ALL ${ctx.results.length} SELECTED RENDER VERIFICATION CHECK(S) PASSED (backend=${observedBackend})!`
      : `ALL ${ctx.results.length} ORTHOGONAL RENDER VERIFICATION CHECKS ACROSS ${DIMENSION_CATALOG.length} DIMENSIONS PASSED (backend=${observedBackend})!`,
  );
  if (runParity) {
    await runDualBackendParity();
  }
} finally {
  await ctx.close();
}
