#!/usr/bin/env node
// End-to-end shutter verification. Run after building Hypit with a WebGPU-capable browser and FFmpeg.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { openNodeHypitApplication } from "../dist/application-node.js";
import { createNleProject, serializeNleProject } from "../packages/nle/dist/index.js";
import { NleCompilationCache, openNleDeliveryService, prepareNleCompilation } from "../packages/nle/dist/delivery/index.js";
import { openLocalRenderRuntime } from "../packages/render-local/dist/index.js";

const run = promisify(execFile);
const work = await mkdtemp(join(tmpdir(), "hypit-shutter-"));
const root = join(work, "project");
const cacheRoot = join(work, "cache");
const runtime = openLocalRenderRuntime({ cacheRoot });
const app = openNodeHypitApplication({ dataRoot: join(work, "data"), cacheRoot, renderRuntime: runtime });
const frameRate = { numerator: 12, denominator: 1 };
const canvas = { width: 768, height: 512, background: "#000000" };
const time = (n, d = 1) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: d } });
const piece = (start, end, sourceAtStart, rate) => ({
  target: { start, end }, sourceAtStart, rate: { numerator: rate, denominator: 1 },
});

// At every integer frame these two trajectories coincide. The first jumps between
// two holds, the second moves continuously at 6x between frames 14 and 15.
const left = time(3, 4), right = time(5, 4), cut = time(29, 24);
const jumpAt = instant => ({ pieces: [piece(time(0), instant, left, 0), piece(instant, time(2), right, 0)] });
const jump = jumpAt(cut);
const ramp = { pieces: [
  piece(time(0), time(14, 12), left, 0), piece(time(14, 12), time(15, 12), left, 6),
  piece(time(15, 12), time(2), right, 0),
] };
const drivers = ["placement", "shaderclock"];
const track = item => ({ kind: "picture", id: "track-" + item.id, enabled: true, items: [item] });
const present = (id, y = 0) => ({
  id, kind: "present", enabled: true, start: time(0), duration: time(2),
  picture: {
    frame: { width: 768, height: 128, fit: "fill" },
    ...(y === 0 ? {} : { transform: { y } }),
  },
});

async function strip(id) {
  const directory = join(root, "components", id);
  await mkdir(directory, { recursive: true });
  const x = id === "placement" ? "384.0" : "(384.0 + (b.u_source_time - 1.0) * 600.0)";
  const fragment = `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
    let c = select(0.0, 1.0, abs(in.uv.x * 768.0 - ${x}) < 48.0);
    return vec4<f32>(c, c, c, 1.0);
  }`;
  await writeFile(join(directory, "index.ts"), `
    import { defineComponent } from "@hypit/sdk";
    export default defineComponent({
      id: "${id}", title: "${id}", timeline: "card", props: {}, sourceTime: () => ({ kind: "timed" }),
      render: () => ({
        region: { x: 0, y: 0, width: 768, height: 128 },
        visual: { kind: "shader", shader: { passes: [{ id: "main", inputs: {}, fragment: ${JSON.stringify(fragment)} }] } }
      })
    });
  `);
  const item = {
    ...present("strip-" + id), source: "component", component: { package: "local/" + id, symbol: id },
    parameters: {}, sourceTime: { pieces: [piece(time(0), time(2), time(0), 1)] },
  };
  if (id === "placement") {
    item.picture.animations = { x: { keyframes: [{ at: time(0), value: -600 }, { at: time(2), value: 600 }] } };
  }
  return {
    id, name: id, picture: { canvas: { width: 768, height: 128 }, tracks: [track(item)], transitions: [] },
    audio: { tracks: [], buses: [], crossfades: [] }, groups: [],
  };
}

async function decode(path) {
  const { stdout } = await run("ffmpeg", ["-v", "error", "-i", path, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
    { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

const frameBytes = canvas.width * canvas.height * 3;
function checkFrame(rgb, frame, swapped, label) {
  const counts = [];
  for (let band = 0; band < 4; band++) {
    const start = (band * 128 + 64) * canvas.width * 3;
    const row = Array.from({ length: canvas.width }, (_, x) => rgb[start + 3 * x]);
    const moving = (band % 2 === 1) !== swapped;
    const partial = row.filter(r => r > 10 && r < 245).length;
    const message = `${label} F${frame} band ${band} (${partial} intermediate pixels)`;
    assert(row[frame === 14 ? 234 : 534] > 100, message);
    assert(row[frame === 14 ? 534 : 234] < 10, message);
    assert(moving ? partial > 80 : partial < 8, message);
    counts.push(partial);
  }
  console.log(`${label} F${frame} intermediate pixels across four rows`, counts);
}

// F14 + 1/6 frame lands exactly on the middle sample of a leading 120° shutter.
// The forward cut selects the second pose there. Neither pose visits x=320.
function checkCut(rgb) {
  for (const y of [64, 320]) {
    const red = x => rgb[(y * canvas.width + x) * 3];
    assert(red(234) > 90 && red(234) < 125 && red(534) > 130 && red(534) < 165 && red(320) < 8,
      `F14 y=${y} expected two separated poses, got ${[red(234), red(320), red(534)]}`);
    console.log("120° leading shutter at the cut, left / gap / right", red(234), red(320), red(534));
  }
}

try {
  const registration = await app.createProject({ root, name: "Shutter timing" });
  const lease = await app.openProject({ id: registration.id });
  const host = lease.host;
  const document = "timeline.svml";
  const children = await Promise.all(drivers.map(strip));
  await host.components.refresh();
  const base = createNleProject({ id: "shutter", name: "Shutter", canvas: { width: 768, height: 512 } });
  const project = (swapped, inside = false) => {
    const tracks = drivers.flatMap((composition, index) => (swapped ? [ramp, jump] : [jump, ramp]).map((sourceTime, offset) => {
      const band = index * 2 + offset;
      const item = present("band-" + band, 128 * band);
      item.picture.motionBlur = { shutterAngle: index === 0 ? 180 : 360 };
      if (inside && offset === 0) {
        item.picture.motionBlur = { shutterAngle: 120, anchor: "leading" };
        sourceTime = jumpAt(time(85, 72));
      }
      return track({ ...item, source: "composition", composition, sourceTime });
    }));
    const main = base.compositions[0];
    return { ...base, compositions: [{ ...main, picture: { ...main.picture, tracks } }, ...children] };
  };
  const original = project(false);
  await writeFile(join(root, document), serializeNleProject(original));
  const delivery = openNleDeliveryService({ host, executor: runtime.video });
  try {
    const handle = await delivery.start({
      document, destination: "exports/shutter.mp4", profile: { picture: { ...canvas, frameRate, quality: "standard" } },
    });
    let result;
    do {
      await delay(100);
      result = delivery.observe(handle);
    } while (result.state === "running" || result.state === "queued");
    if (result.state !== "complete") throw new Error(JSON.stringify(result));
    const rgb = await decode(result.result.resource.address);
    assert.equal(rgb.length, 24 * frameBytes);
    for (const frame of [14, 15]) checkFrame(rgb.subarray(frameBytes * frame), frame, false, "export");

    // Change just the paths between centres and reuse the same preview session and node IDs.
    const cache = new NleCompilationCache();
    const previews = [[[0, 14, 21], 14, "standard"], [[15], 15, "draft"]];
    for (const [snapshot, swapped, inside] of [[original, false, false], [project(true), true, false], [project(false, true), false, true]]) {
      const compilation = await prepareNleCompilation({
        host, document, snapshot, composition: snapshot.compositions[0].id, pictureOnly: true, cache,
      });
      for (const [frames, frame, quality] of inside ? previews.slice(0, 1) : previews) {
        const program = compilation.compilePicture({ frameRate, frames, quality, canvas: { ...canvas, alpha: "opaque" } });
        const capture = await runtime.video.openCapture({ program, picture: { alpha: "opaque", matte: canvas.background } });
        try {
          const [png] = await capture.captureFrames([frames.indexOf(frame)]);
          const path = join(work, "preview.png");
          await writeFile(path, png);
          const pixels = await decode(path);
          if (inside) checkCut(pixels);
          else checkFrame(pixels, frame, swapped, swapped ? "preview after retime" : "preview");
        } finally {
          await capture.close();
        }
      }
    }
  } finally {
    delivery.close();
    await lease.close();
  }
} finally {
  try { await app.close(); } finally {
    try { await runtime.close(); } finally { await rm(work, { recursive: true, force: true }); }
  }
}
