import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExecutionClient, Publication } from "@hypit/execution";
import { openNodeProjectHost, writeNodeProjectManifest } from "@hypit/project/node";
import {
  LocalMediaSourcePreviews,
  inspectMediaFileForAdoption,
} from "@hypit/render-local/media";
import { createNodeCanvas, openNodeCanvas } from "../src/node.js";
import {
  CanvasStudioProductSession,
  readProjectCanvasMedia,
} from "../src/session/host.js";
import {
  canvasStudioNodeProductAdapter,
  parseCanvasMediaQuery,
} from "../src/session/node-adapter.js";

function runFfmpeg(args: readonly string[]): void {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args]);
}

function probePixels(bytes: Uint8Array, mediaType: string): { width: number; height: number; pixFmt: string; hasTransparentPixel: boolean } {
  const dir = execFileSync("mktemp", ["-d"]).toString("utf8").trim();
  const ext = mediaType === "image/jpeg" ? "jpg" : "png";
  const file = join(dir, `img.${ext}`);
  try {
    execFileSync("node", ["-e", `require("fs").writeFileSync(process.argv[1], Buffer.from(process.argv[2], "base64"))`, file, Buffer.from(bytes).toString("base64")]);
    const info = JSON.parse(execFileSync("ffprobe", [
      "-hide_banner", "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height,pix_fmt", "-of", "json", file,
    ]).toString("utf8")) as { streams: { width: number; height: number; pix_fmt: string }[] };
    const stream = info.streams[0]!;
    const rgba = execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-i", file, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
    ], { maxBuffer: 32 * 1024 * 1024 });
    let hasTransparentPixel = false;
    for (let i = 3; i < rgba.byteLength; i += 4) {
      if (rgba[i]! < 250) { hasTransparentPixel = true; break; }
    }
    return { width: stream.width, height: stream.height, pixFmt: stream.pix_fmt, hasTransparentPixel };
  } finally {
    execFileSync("rm", ["-rf", dir]);
  }
}

async function createTestProject(options: {
  readonly executionClients?: readonly ExecutionClient[];
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "hypit-canvas-cache-test-"));
  await writeNodeProjectManifest(root, {
    format: "hypit.project",
    name: "Cache Test",
  });
  const open = async () => openNodeProjectHost({
    root,
    watchComponents: false,
    mediaInspector: (path, mediaType, signal) => inspectMediaFileForAdoption(path, mediaType, signal === undefined ? {} : { signal }),
    mediaViewExecutor: directory => {
      const source = new LocalMediaSourcePreviews(directory);
      return {
        sourcePreview: (media, request, signal) => source.read(media, request, signal),
        poster: (media, signal) => source.readPoster(media, signal),
        resourcePoster: (request, signal) => source.readResourcePoster(request, signal),
        close: () => source.close(),
      };
    },
    ...(options.executionClients === undefined ? {} : {
      executionClients: options.executionClients.map(client => ({
        environment: client.environment,
        client,
        close() {},
      })),
    }),
  });
  return { root, open, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function startAdapterServer(session: CanvasStudioProductSession) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    void (async () => {
      if (url.pathname.startsWith("/api/projects/p1/")) {
        const rest = url.pathname.slice("/api/projects/p1/".length);
        const [namespace, ...tail] = rest.split("/");
        const handled = await canvasStudioNodeProductAdapter.handleProject!({
          request,
          response,
          projectId: "p1",
          namespace: namespace!,
          rest: tail.join("/"),
          url,
          signal: controller.signal,
          session,
          openProject: async () => ({
            handle: "p1",
            project: { id: "p1", root: session.project.boundary.root, name: session.project.boundary.manifest.name, exists: true, managed: false, pinned: false },
            host: session.project,
            close: async () => {},
          }) as never,
        });
        if (handled) return;
      }
      const handled = await canvasStudioNodeProductAdapter.handle({
        request,
        response,
        sessionHandle: "s1",
        session,
        pathname: url.pathname,
        url,
        signal: controller.signal,
      });
      if (!handled && !response.headersSent) response.writeHead(404).end();
    })();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

test("Project Media posters: scaling, no-upscale, alpha preservation, video duration, and strict hash invalidation", async () => {
  const fixtureDir = await mkdtemp(join(tmpdir(), "hypit-media-fixtures-"));
  const project = await createTestProject();
  try {
    // 1. Opaque 1920x1080 PNG
    const opaquePng = join(fixtureDir, "opaque.png");
    runFfmpeg(["-f", "lavfi", "-i", "color=c=red:s=1920x1080:d=1", "-frames:v", "1", "-pix_fmt", "rgb24", opaquePng]);

    // 2. Transparent 800x800 PNG (half transparent, half blue)
    const alphaPng = join(fixtureDir, "alpha.png");
    runFfmpeg(["-f", "lavfi", "-i", "color=c=blue@0.0:s=800x800:d=1,format=rgba,drawbox=x=0:y=0:w=400:h=800:color=blue@1.0:t=fill", "-frames:v", "1", alphaPng]);

    // 3. Tiny 120x80 PNG (must NOT upscale!)
    const tinyPng = join(fixtureDir, "tiny.png");
    runFfmpeg(["-f", "lavfi", "-i", "color=c=green:s=120x80:d=1", "-frames:v", "1", "-pix_fmt", "rgb24", tinyPng]);

    // 4. Real 2-second 1280x720 MP4 video
    const sampleMp4 = join(fixtureDir, "clip.mp4");
    runFfmpeg(["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", sampleMp4]);

    const host = await project.open();
    try {
      await createNodeCanvas(host, "canvas.json", "Test Canvas");
      const aOpaque = await host.assets.adopt({ sourcePath: opaquePng, sourceName: "opaque.png", mediaType: "image/png" });
      const aAlpha = await host.assets.adopt({ sourcePath: alphaPng, sourceName: "alpha.png", mediaType: "image/png" });
      const aTiny = await host.assets.adopt({ sourcePath: tinyPng, sourceName: "tiny.png", mediaType: "image/png" });
      const aVideo = await host.assets.adopt({ sourcePath: sampleMp4, sourceName: "clip.mp4", mediaType: "video/mp4" });

      const catalog = await host.assets.observe();
      const entryOf = (path: string) => catalog.entries.find(e => e.reference.path === path)!;
      const versionOf = (path: string) => {
        const e = entryOf(path);
        assert.equal(e.state, "available");
        return e.family !== undefined ? e.picture?.version : undefined;
      };

      const canvas = await openNodeCanvas(host, "canvas.json");
      const session = new CanvasStudioProductSession(host, canvas);
      const server = await startAdapterServer(session);

      try {
        // Opaque 1080p -> 480p JPEG immutable
        const vOpaque = versionOf(aOpaque.reference.path)!;
        const rOpaque = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aOpaque.reference.path)}&v=${encodeURIComponent(vOpaque)}&variant=poster`);
        assert.equal(rOpaque.status, 200);
        assert.equal(rOpaque.headers.get("content-type"), "image/jpeg");
        assert.equal(rOpaque.headers.get("cache-control"), "public, max-age=31536000, immutable");
        const etagOpaque = rOpaque.headers.get("etag");
        assert.ok(etagOpaque);
        const bytesOpaque = new Uint8Array(await rOpaque.arrayBuffer());
        const pxOpaque = probePixels(bytesOpaque, "image/jpeg");
        assert.equal(pxOpaque.height, 480);
        assert.ok(pxOpaque.width >= 852 && pxOpaque.width <= 854, `expected ~853w, got ${pxOpaque.width}`);

        // ETag 304 Not Modified
        const r304 = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aOpaque.reference.path)}&v=${encodeURIComponent(vOpaque)}&variant=poster`, {
          headers: { "if-none-match": etagOpaque },
        });
        assert.equal(r304.status, 304);

        // Transparent PNG -> stays image/png AND preserves alpha!
        const vAlpha = versionOf(aAlpha.reference.path)!;
        const rAlpha = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aAlpha.reference.path)}&v=${encodeURIComponent(vAlpha)}&variant=poster`);
        assert.equal(rAlpha.status, 200);
        assert.equal(rAlpha.headers.get("content-type"), "image/png");
        const pxAlpha = probePixels(new Uint8Array(await rAlpha.arrayBuffer()), "image/png");
        assert.equal(pxAlpha.width, 480);
        assert.equal(pxAlpha.height, 480);
        assert.equal(pxAlpha.hasTransparentPixel, true, "transparent pixels MUST be preserved in poster");

        // Tiny 120x80 -> NEVER upscaled
        const vTiny = versionOf(aTiny.reference.path)!;
        const rTiny = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aTiny.reference.path)}&v=${encodeURIComponent(vTiny)}&variant=poster`);
        assert.equal(rTiny.status, 200);
        const pxTiny = probePixels(new Uint8Array(await rTiny.arrayBuffer()), rTiny.headers.get("content-type")!);
        assert.equal(pxTiny.width, 120);
        assert.equal(pxTiny.height, 80);

        // Video poster -> JPEG + duration header + Range 206 on original
        const vVideo = versionOf(aVideo.reference.path)!;
        const rVideoPoster = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aVideo.reference.path)}&v=${encodeURIComponent(vVideo)}&variant=poster`);
        assert.equal(rVideoPoster.status, 200);
        assert.equal(rVideoPoster.headers.get("content-type"), "image/jpeg");
        assert.equal(rVideoPoster.headers.get("cache-control"), "public, max-age=31536000, immutable");
        const dur = Number(rVideoPoster.headers.get("x-hypit-media-duration"));
        assert.ok(Math.abs(dur - 2) < 0.2, `expected ~2s duration header, got ${dur}`);

        const rRange = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aVideo.reference.path)}&v=${encodeURIComponent(vVideo)}&variant=original`, {
          headers: { range: "bytes=0-63" },
        });
        assert.equal(rRange.status, 206);
        assert.equal((await rRange.arrayBuffer()).byteLength, 64);
        assert.equal(rRange.headers.get("cache-control"), "public, max-age=31536000, immutable");

        const r416 = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aVideo.reference.path)}&v=${encodeURIComponent(vVideo)}&variant=original`, {
          headers: { range: "bytes=99999999-100000000" },
        });
        assert.equal(r416.status, 416);
        assert.equal(r416.headers.get("cache-control"), "no-store");

        // Unversioned request MUST NOT be marked immutable
        const rUnversioned = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aOpaque.reference.path)}&variant=poster`);
        assert.equal(rUnversioned.status, 200);
        assert.equal(rUnversioned.headers.get("cache-control"), "no-store");

        // STRICT HASH INVALIDATION: overwrite media file in-place -> old version returns 409 Conflict (no-store), new version returns new ETag & bytes!
        const resolved = await host.assets.resolveMedia(aOpaque.reference);
        const replacement = join(fixtureDir, "opaque-yellow.png");
        runFfmpeg(["-f", "lavfi", "-i", "color=c=yellow:s=1920x1080:d=1", "-frames:v", "1", "-pix_fmt", "rgb24", replacement]);
        await new Promise(r => setTimeout(r, 20));
        await writeFile(resolved.resource.address, await readFile(replacement));
        const refreshed = await host.assets.refresh();
        const newEntry = refreshed.entries.find(e => e.reference.path === aOpaque.reference.path)!;
        const vOpaque2 = newEntry.state === "available" && newEntry.family !== undefined ? newEntry.picture?.version : undefined;
        assert.ok(vOpaque2 && vOpaque2 !== vOpaque, "overwritten file MUST produce a new version hash");

        const rStale = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aOpaque.reference.path)}&v=${encodeURIComponent(vOpaque)}&variant=poster`);
        assert.equal(rStale.status, 409, "stale version MUST be rejected with 409 Conflict");
        assert.equal(rStale.headers.get("cache-control"), "no-store");

        const rFresh = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aOpaque.reference.path)}&v=${encodeURIComponent(vOpaque2)}&variant=poster`);
        assert.equal(rFresh.status, 200);
        const etagOpaque2 = rFresh.headers.get("etag");
        assert.notEqual(etagOpaque2, etagOpaque, "new file MUST produce a distinct ETag");
        const bytesOpaque2 = new Uint8Array(await rFresh.arrayBuffer());
        assert.notDeepEqual(bytesOpaque2, bytesOpaque, "new file MUST produce updated poster bytes");

        // ATOMIC RENAME REPLACEMENT (same byte length): inode/ctime change MUST invalidate!
        const sameSizeTarget = join(fixtureDir, "same-size.png");
        await writeFile(sameSizeTarget, await readFile(opaquePng));
        await new Promise(r => setTimeout(r, 20));
        await rename(sameSizeTarget, resolved.resource.address);
        const refreshedRename = await host.assets.refresh();
        const renameEntry = refreshedRename.entries.find(e => e.reference.path === aOpaque.reference.path)!;
        const vOpaque3 = renameEntry.state === "available" && renameEntry.family !== undefined ? renameEntry.picture?.version : undefined;
        assert.ok(vOpaque3 && vOpaque3 !== vOpaque2, "atomic rename MUST produce a new version hash via inode/ctime");

        // MANIFEST ROTATION CHANGE (0 -> 90 deg): MUST invalidate version & produce transposed poster dimensions!
        const manifestAbs = join(project.root, aOpaque.reference.path);
        const manifestDoc = JSON.parse(await readFile(manifestAbs, "utf8")) as {
          media: { interpretation: { picture: { interpretation: { rotationDegrees: number } } } };
        };
        manifestDoc.media.interpretation.picture.interpretation.rotationDegrees = 90;
        await new Promise(r => setTimeout(r, 20));
        await writeFile(manifestAbs, JSON.stringify(manifestDoc, null, 2));
        const refreshedRot = await host.assets.refresh();
        const rotEntry = refreshedRot.entries.find(e => e.reference.path === aOpaque.reference.path)!;
        const vOpaque4 = rotEntry.state === "available" && rotEntry.family !== undefined ? rotEntry.picture?.version : undefined;
        assert.ok(vOpaque4 && vOpaque4 !== vOpaque3, "manifest edit MUST invalidate version hash");
        const rRot = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aOpaque.reference.path)}&v=${encodeURIComponent(vOpaque4)}&variant=poster`);
        assert.equal(rRot.status, 200);
        const pxRot = probePixels(new Uint8Array(await rRot.arrayBuffer()), rRot.headers.get("content-type")!);
        assert.ok(pxRot.height > pxRot.width, `rotated 90 deg poster must be portrait, got ${pxRot.width}x${pxRot.height}`);

        // LONG VERSION STRING (>512 chars from long filenames/paths): MUST stay immutable, NOT downgrade to no-store!
        const longName = `${"nested-segment-name-".repeat(7)}hero.png`;
        const aLong = await host.assets.adopt({ sourcePath: tinyPng, sourceName: longName, mediaType: "image/png" });
        const refreshedLong = await host.assets.refresh();
        const longEntry = refreshedLong.entries.find(e => e.reference.path === aLong.reference.path)!;
        const vLong = longEntry.state === "available" && longEntry.family !== undefined ? longEntry.picture?.version : undefined;
        assert.ok(vLong && vLong.length > 512, `expected long version string >512 chars, got ${vLong?.length}`);
        const rLong = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=media&path=${encodeURIComponent(aLong.reference.path)}&v=${encodeURIComponent(vLong)}&variant=poster`);
        assert.equal(rLong.status, 200);
        assert.equal(rLong.headers.get("cache-control"), "public, max-age=31536000, immutable");
      } finally {
        await server.close();
        await session.close();
      }
    } finally {
      await host.close();
    }
  } finally {
    await project.cleanup();
    await rm(fixtureDir, { recursive: true, force: true });
  }
});

test("AI Output posters: disk cache hit skips openResource, in-flight dedup, alpha preservation, auth boundary, corruption recovery, and batch histories", async () => {
  const fixtureDir = await mkdtemp(join(tmpdir(), "hypit-output-fixtures-"));
  const opaqueFile = join(fixtureDir, "gen-opaque.png");
  const alphaFile = join(fixtureDir, "gen-alpha.png");
  const videoFile = join(fixtureDir, "gen-video.mp4");
  runFfmpeg(["-f", "lavfi", "-i", "color=c=purple:s=1536x1024:d=1", "-frames:v", "1", "-pix_fmt", "rgb24", opaqueFile]);
  runFfmpeg(["-f", "lavfi", "-i", "color=c=red@0.0:s=640x640:d=1,format=rgba,drawbox=x=0:y=0:w=320:h=640:color=red@1.0:t=fill", "-frames:v", "1", alphaFile]);
  runFfmpeg(["-f", "lavfi", "-i", "testsrc2=size=960x540:rate=24:duration=1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", videoFile]);

  const invOpaque = "11111111-1111-4111-8111-111111111111";
  const invAlpha = "22222222-2222-4222-8222-222222222222";
  const invVideo = "33333333-3333-4333-8333-333333333333";
  const filesByKey: Record<string, { path: string; mediaType: string; size: number }> = {
    [`${invOpaque}:image:image-1`]: { path: opaqueFile, mediaType: "image/png", size: (await stat(opaqueFile)).size },
    [`${invAlpha}:image:image-1`]: { path: alphaFile, mediaType: "image/png", size: (await stat(alphaFile)).size },
    [`${invVideo}:video:video-1`]: { path: videoFile, mediaType: "video/mp4", size: (await stat(videoFile)).size },
  };
  const openCounts = new Map<string, number>();

  const mockExecution: ExecutionClient = {
    environment: "env-test",
    async capabilities() { return []; },
    async quote() { throw new Error("unused"); },
    async start() { throw new Error("unused"); },
    async wait() { throw new Error("unused"); },
    async cancel() { throw new Error("unused"); },
    async get(address) {
      return {
        format: "hypit.invocation",
        address,
        capability: "mock/model",
        endpoint: "default",
        phase: "complete",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      };
    },
    async publication(address): Promise<Publication | undefined> {
      const match = Object.entries(filesByKey).find(([k]) => k.startsWith(`${address.invocation}:`));
      if (!match) return undefined;
      const [, output, resource] = match[0].split(":") as [string, string, string];
      const info = match[1];
      return {
        format: "hypit.publication",
        address,
        capability: "mock/model",
        publishedAt: "2026-01-01T00:00:01.000Z",
        outputs: {
          [output]: {
            type: "media",
            value: {},
            resources: {
              [resource]: { path: `${resource}.bin`, mediaType: info.mediaType, size: info.size },
            },
          },
        },
      };
    },
    async openResource(address, output, resource) {
      const k = `${address.invocation}:${output}:${resource}`;
      openCounts.set(k, (openCounts.get(k) ?? 0) + 1);
      const info = filesByKey[k];
      if (!info) throw new Error("missing");
      return {
        mediaType: info.mediaType,
        size: info.size,
        bytes: (async function* () { yield* createReadStream(info.path); })(),
      };
    },
  };

  const project = await createTestProject({ executionClients: [mockExecution] });
  try {
    await writeFile(join(project.root, "canvas.json"), JSON.stringify({
      format: "hypit.canvas",
      id: "canvas-test",
      name: "Output Test",
      nodes: [
        { id: "n-opaque", media: "image", recipe: { model: "mock/model", inputs: {} } },
        { id: "n-alpha", media: "image", recipe: { model: "mock/model", inputs: {} } },
        { id: "n-video", media: "video", recipe: { model: "mock/model", inputs: {} } },
        { id: "n-other", media: "image", recipe: { model: "mock/model", inputs: {} } },
      ],
      layout: {
        "n-opaque": { x: 0, y: 0 },
        "n-alpha": { x: 300, y: 0 },
        "n-video": { x: 600, y: 0 },
        "n-other": { x: 900, y: 0 },
      },
      results: {
        "n-opaque": {
          invocations: [{ environment: "env-test", invocation: invOpaque }],
          current: { kind: "resource", address: { environment: "env-test", invocation: invOpaque }, output: "image", resource: "image-1" },
        },
        "n-alpha": {
          invocations: [{ environment: "env-test", invocation: invAlpha }],
          current: { kind: "resource", address: { environment: "env-test", invocation: invAlpha }, output: "image", resource: "image-1" },
        },
        "n-video": {
          invocations: [{ environment: "env-test", invocation: invVideo }],
          current: { kind: "resource", address: { environment: "env-test", invocation: invVideo }, output: "video", resource: "video-1" },
        },
      },
    }, null, 2));

    const host = await project.open();
    const canvas = await openNodeCanvas(host, "canvas.json");
    const session = new CanvasStudioProductSession(host, canvas);
    const server = await startAdapterServer(session);

    try {
      // 1. In-flight dedup: 10 concurrent poster requests open the output resource EXACTLY ONCE!
      const opaqueUrl = `${server.baseUrl}/api/projects/p1/canvas-media?kind=output&node=n-opaque&env=env-test&inv=${invOpaque}&out=image&res=image-1&variant=poster`;
      const concurrent = await Promise.all(Array.from({ length: 10 }, () => fetch(opaqueUrl)));
      for (const r of concurrent) {
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("content-type"), "image/jpeg");
        assert.equal(r.headers.get("cache-control"), "public, max-age=31536000, immutable");
      }
      assert.equal(openCounts.get(`${invOpaque}:image:image-1`), 1, "10 concurrent requests must deduplicate to 1 openResource");

      // 2. Subsequent call hits disk cache with 0 openResource calls!
      const rHit = await fetch(opaqueUrl);
      assert.equal(rHit.status, 200);
      assert.equal(openCounts.get(`${invOpaque}:image:image-1`), 1, "cache hit MUST NOT call openResource");

      // 3. Transparent RGBA AI output preserves PNG alpha!
      const rAlpha = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=output&node=n-alpha&env=env-test&inv=${invAlpha}&out=image&res=image-1&variant=poster`);
      assert.equal(rAlpha.status, 200);
      assert.equal(rAlpha.headers.get("content-type"), "image/png");
      const pxAlpha = probePixels(new Uint8Array(await rAlpha.arrayBuffer()), "image/png");
      assert.equal(pxAlpha.width, 480);
      assert.equal(pxAlpha.height, 480);
      assert.equal(pxAlpha.hasTransparentPixel, true);

      // 4. Video AI output poster includes duration header & crisp JPEG frame!
      const rVideo = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=output&node=n-video&env=env-test&inv=${invVideo}&out=video&res=video-1&variant=poster`);
      assert.equal(rVideo.status, 200);
      assert.equal(rVideo.headers.get("content-type"), "image/jpeg");
      const dur = Number(rVideo.headers.get("x-hypit-media-duration"));
      assert.ok(Math.abs(dur - 1.5) < 0.2, `expected ~1.5s duration header, got ${dur}`);

      // 5. Authorization boundary: n-other cannot read n-opaque's invocation!
      const rUnauth = await fetch(`${server.baseUrl}/api/projects/p1/canvas-media?kind=output&node=n-other&env=env-test&inv=${invOpaque}&out=image&res=image-1&variant=poster`);
      assert.ok(rUnauth.status >= 400 && rUnauth.status < 500, `cross-node unattached access must be rejected, got ${rUnauth.status}`);

      // 6. Wrong version hash returns 409 Conflict + no-store
      const rBadVer = await fetch(`${opaqueUrl}&v=0000000000000000`);
      assert.equal(rBadVer.status, 409);
      assert.equal(rBadVer.headers.get("cache-control"), "no-store");

      // 7. Batch histories observation returns all 3 nodes in 1 call
      const batchRes = await fetch(`${server.baseUrl}/api/observe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "histories", nodes: ["n-opaque", "n-alpha", "n-video"] }),
      });
      assert.equal(batchRes.status, 200);
      const batch = await batchRes.json() as { kind: string; entries: Record<string, { files: unknown[]; runs: unknown[] }> };
      assert.equal(batch.kind, "histories");
      assert.equal(Object.keys(batch.entries).length, 3);
      assert.equal(batch.entries["n-opaque"]!.files.length, 1);
      assert.equal(batch.entries["n-video"]!.files.length, 1);
    } finally {
      await server.close();
      await session.close();
      await host.close();
    }

    // 8. FULL RESTART SIMULATION + CORRUPTION RECOVERY
    const host2 = await project.open();
    const canvas2 = await openNodeCanvas(host2, "canvas.json");
    try {
      // Fresh host2 / fresh LocalMediaSourcePreviews hits disk cache -> STILL 0 new openResource calls!
      const q = parseCanvasMediaQuery(new URL(`http://127.0.0.1/api/projects/p1/canvas-media?kind=output&node=n-opaque&env=env-test&inv=${invOpaque}&out=image&res=image-1&variant=poster`));
      const hitAfterRestart = await readProjectCanvasMedia(host2, canvas2, q, new AbortController().signal);
      assert.equal(hitAfterRestart.kind, "buffered");
      assert.equal(openCounts.get(`${invOpaque}:image:image-1`), 1, "restart MUST hit persistent disk cache with 0 openResource calls");

      // Corrupt the cached preview.bin on disk -> MUST self-heal, persist healed entry, and hit cache on next call!
      const cacheDir = join(project.root, ".hypit/cache/media");
      const dirs = await readdir(cacheDir);
      const targetDir = dirs.find(d => d === hitAfterRestart.etag);
      assert.ok(targetDir, "expected cache directory matching etag");
      await writeFile(join(cacheDir, targetDir, "preview.bin"), Buffer.alloc(0));

      const healed = await readProjectCanvasMedia(host2, canvas2, q, new AbortController().signal);
      assert.equal(healed.kind, "buffered");
      assert.ok(healed.bytes.byteLength > 1000, "corrupted empty preview.bin must self-heal");
      assert.equal(openCounts.get(`${invOpaque}:image:image-1`), 2, "corrupted entry should re-open resource once to heal");

      // Next read MUST hit the newly persisted healed entry (0 extra openResource calls!)
      const afterHealHit = await readProjectCanvasMedia(host2, canvas2, q, new AbortController().signal);
      assert.equal(afterHealHit.kind, "buffered");
      assert.equal(openCounts.get(`${invOpaque}:image:image-1`), 2, "post-heal read must hit healed disk cache");

      // Corrupt samples.json -> MUST also self-heal and re-persist cleanly!
      await writeFile(join(cacheDir, targetDir, "samples.json"), "{broken json");
      const healedMeta = await readProjectCanvasMedia(host2, canvas2, q, new AbortController().signal);
      assert.equal(healedMeta.kind, "buffered");
      assert.equal(openCounts.get(`${invOpaque}:image:image-1`), 3, "corrupted samples.json should heal once");
      const afterMetaHealHit = await readProjectCanvasMedia(host2, canvas2, q, new AbortController().signal);
      assert.equal(afterMetaHealHit.kind, "buffered");
      assert.equal(openCounts.get(`${invOpaque}:image:image-1`), 3, "post-meta-heal read must hit healed disk cache");

      // SVG passthrough preserves exact bytes verbatim
      const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="30"/></svg>');
      const svgPoster = await host2.assets.views!.readResourcePoster!({
        cacheIdentity: "svg-verbatim-1",
        mediaType: "image/svg+xml",
        open: async () => ({ mediaType: "image/svg+xml", size: svgBytes.byteLength, bytes: [svgBytes] }),
      }, new AbortController().signal);
      assert.equal(svgPoster.mediaType, "image/svg+xml");
      assert.deepEqual(Buffer.from(svgPoster.bytes), svgBytes, "SVG must be preserved verbatim");
    } finally {
      canvas2.close();
      await host2.close();
    }
  } finally {
    await project.cleanup();
    await rm(fixtureDir, { recursive: true, force: true });
  }
});
