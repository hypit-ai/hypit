import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { createServer, get as httpGet, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  HtmlRenderSegmentArtifact,
  HtmlRenderSegmentEvent,
  HtmlRenderSegmentJob,
  HtmlRenderSegmentStore,
} from "@hypit/picture-program/video";
import { serveApplicationEventStream } from "@hypit/application/node";
import {
  createProjectManifest,
  createProjectPackageEnvironment,
  openProjectHost,
  openProjectResourceGateway,
  type HypitPackageModule,
  type ProjectComponentService,
  type ProjectPackageEnvironment,
} from "@hypit/project";
import { createNodeProjectFiles } from "@hypit/project/node";
import { openNodeProjectAssetService } from "@hypit/media/asset/service/node";
import { createNleProject, type NleProject } from "../src/index.js";
import { NleCompilationCache } from "../src/delivery/index.js";
import { nleRenderContributionKind, type NleRenderContribution } from "../src/delivery/render-contribution.js";
import { nleComponentDefinitionKind } from "../src/surface/component-definition.js";
import { ProjectSegmentCoordinator } from "../src/session/segment-coordinator.js";
import type { NleStudioRenderSegmentsProjection } from "../src/session/protocol.js";

const frame = (n: number) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 24 } });

function makeHeavyCanvasPackage(symbol: string): HypitPackageModule {
  const renderContribution: NleRenderContribution = {
    components: [{
      symbol,
      prepare: ({ parameters }) => ({
        region: { x: 0, y: 0, width: 1280, height: 720 },
        visual: {
          kind: "canvas",
          prepare: "return {};",
          setup: `return () => { void ${JSON.stringify(parameters?.index ?? 0)}; };`,
        },
      }),
    }],
  };
  return {
    package: "local/scene",
    contributions: [
      {
        kind: nleComponentDefinitionKind,
        value: {
          kind: nleComponentDefinitionKind,
          package: "local/scene",
          components: [{
            component: { package: "local/scene", symbol },
            role: "component",
            sourceTime: () => ({ kind: "timed" as const }),
          }],
        },
      },
      {
        kind: nleRenderContributionKind,
        value: renderContribution,
      },
    ],
    catalog: [],
  };
}

function makeMultiSegmentProject(clipCount: number, clipFrames = 96, symbol = "HeavyCard"): NleProject {
  const base = createNleProject({
    id: "atomic-seg-test",
    name: "Atomic Seg Test",
    compositionId: "main",
    editRate: { numerator: 24, denominator: 1 },
    canvas: { width: 1280, height: 720 },
  });
  const comp = base.compositions[0]!;
  return {
    ...base,
    compositions: [{
      ...comp,
      picture: {
        ...comp.picture,
        tracks: [{
          id: "track-1",
          name: "V1",
          role: "component",
          enabled: true,
          items: Array.from({ length: clipCount }, (_, i) => ({
            id: `clip-${i}`,
            kind: "present" as const,
            source: "component" as const,
            name: `${symbol}-${i}`,
            enabled: true,
            start: frame(i * clipFrames),
            duration: frame(clipFrames),
            sourceTime: {
              pieces: [{
                target: { start: frame(0), end: frame(clipFrames) },
                sourceAtStart: frame(0),
                rate: { numerator: 1, denominator: 1 },
              }],
            },
            component: { package: "local/scene", symbol },
            parameters: { index: i },
            picture: {
              layout: { x: 0, y: 0, width: 1280, height: 720, fit: "contain" as const },
            },
          })),
        }],
      },
    }],
  };
}

async function openTestHost(symbol = "HeavyCard") {
  const root = await mkdtemp(join(tmpdir(), "hypit-atomic-seg-"));
  const files = createNodeProjectFiles(root);
  const assets = openNodeProjectAssetService({ root, files });
  const manifest = createProjectManifest({ name: "Atomic Seg Test" });
  const env: ProjectPackageEnvironment = createProjectPackageEnvironment(manifest, [makeHeavyCanvasPackage(symbol)]);
  const components: ProjectComponentService = {
    generation: 1,
    environment: env,
    diagnostics: () => [],
    localComponents: () => [],
    packageDirectory: () => undefined,
    subscribe: () => () => {},
    refresh: async () => {},
    close: () => {},
  };
  const host = openProjectHost({
    boundary: { root, manifest },
    files,
    assets,
    components,
    packages: env,
    resources: openProjectResourceGateway(assets),
    executionClients: [],
  });
  return {
    host,
    cleanup: async () => {
      host.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function fakeArtifact(_scope: string, signature: string): HtmlRenderSegmentArtifact {
  return {
    signature,
    width: 1280,
    height: 720,
    frameCount: 96,
    frameRate: { numerator: 24, denominator: 1 },
    quality: "standard",
    encoder: "webcodecs",
    resource: { address: `/tmp/${signature}.mp4`, mediaType: "video/mp4", size: 1024 },
  };
}

describe("ProjectSegmentCoordinator atomic snapshot publication", () => {
  it("never exposes a half-probed torn state while 16-way disk cache probing is in flight", async () => {
    const { host, cleanup } = await openTestHost();
    try {
      let lookupCalls = 0;
      let releaseSecondBatch!: () => void;
      const secondBatchGate = new Promise<void>(resolve => { releaseSecondBatch = resolve; });
      const enqueued: string[] = [];
      const listeners = new Set<(event: HtmlRenderSegmentEvent) => void>();

      const store: HtmlRenderSegmentStore = {
        lookup: async (scope, signature) => {
          lookupCalls += 1;
          // Simulate batch 1 (first 16 segments) resolving immediately while segments 16..27 are still in flight.
          if (lookupCalls > 16) {
            await secondBatchGate;
          }
          return fakeArtifact(scope, signature);
        },
        enqueue: async (job: HtmlRenderSegmentJob) => {
          enqueued.push(job.signature);
          return fakeArtifact(job.scope, job.signature);
        },
        renderImmediate: async job => fakeArtifact(job.scope, job.signature),
        cancel: () => {},
        cancelScope: () => {},
        clearScope: async () => {},
        setForegroundBusy: () => {},
        releaseForegroundLease: () => {},
        subscribe: listener => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };

      const coordinator = new ProjectSegmentCoordinator(host, new NleCompilationCache(), store, "test-scope");
      const publishedEvents: NleStudioRenderSegmentsProjection[] = [];
      coordinator.subscribe((_comp, proj) => publishedEvents.push(proj));

      const project = makeMultiSegmentProject(28, 96);
      coordinator.syncComposition({
        documentPath: "timeline.svml",
        composition: "main",
        snapshot: project,
        rate: { numerator: 24, denominator: 1 },
        canvas: { width: 1280, height: 720 },
      });

      // Wait until the deferred plan (150ms) runs and batch 1 (16 lookups) has completed, while batch 2 is blocked.
      const deadline = Date.now() + 5_000;
      while (lookupCalls < 17 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20));
      }
      assert.ok(lookupCalls >= 17, `expected at least 17 lookups started, got ${lookupCalls}`);

      // CRITICAL INVARIANT: mid-probe projection MUST NOT leak a torn 16-clean + 12-dirty snapshot!
      const midProbe = coordinator.projection("timeline.svml", "main");
      assert.equal(midProbe.segments.length, 0, "mid-probe projection must not expose half-probed segments");
      assert.equal(publishedEvents.length, 0, "must not notify subscribers mid-probe");

      // Release remaining disk lookups; all 28 segments must commit atomically as clean in one transition.
      releaseSecondBatch();
      const finishDeadline = Date.now() + 5_000;
      while (publishedEvents.length === 0 && Date.now() < finishDeadline) {
        await new Promise(r => setTimeout(r, 20));
      }

      const finalProj = coordinator.projection("timeline.svml", "main");
      assert.equal(finalProj.segments.length, 28);
      assert.ok(finalProj.segments.every(seg => seg.status === "clean"), "all 28 segments must be clean atomically");
      assert.ok(finalProj.revision > midProbe.revision, "commit must advance revision monotonically");
      assert.equal(enqueued.length, 0, "fully cached composition must not enqueue any background render jobs");
      assert.equal(publishedEvents.length, 1);
      assert.equal(publishedEvents[0]!.segments.filter(s => s.status === "clean").length, 28);

      // Re-reading projection without state transition returns the exact same immutable snapshot.
      assert.strictEqual(coordinator.projection("timeline.svml", "main"), finalProj);

      coordinator.close();
    } finally {
      await cleanup();
    }
  });

  it("aborts a superseded in-flight disk probe so an older snapshot can never overwrite a newer one", async () => {
    const { host, cleanup } = await openTestHost();
    try {
      let releaseFirstProbe!: () => void;
      const firstProbeGate = new Promise<void>(resolve => { releaseFirstProbe = resolve; });
      let firstProbeStarted = false;
      let blockLookups = true;

      const store: HtmlRenderSegmentStore = {
        lookup: async (scope, signature) => {
          if (blockLookups) {
            firstProbeStarted = true;
            await firstProbeGate;
          }
          return fakeArtifact(scope, signature);
        },
        enqueue: async job => fakeArtifact(job.scope, job.signature),
        renderImmediate: async job => fakeArtifact(job.scope, job.signature),
        cancel: () => {},
        cancelScope: () => {},
        clearScope: async () => {},
        setForegroundBusy: () => {},
        releaseForegroundLease: () => {},
        subscribe: () => () => {},
      };

      const coordinator = new ProjectSegmentCoordinator(host, new NleCompilationCache(), store, "test-scope");
      const snapshotA = makeMultiSegmentProject(6, 96);
      const snapshotB = makeMultiSegmentProject(3, 96);

      coordinator.syncComposition({
        documentPath: "timeline.svml",
        composition: "main",
        snapshot: snapshotA,
        rate: { numerator: 24, denominator: 1 },
        canvas: { width: 1280, height: 720 },
      });

      const deadline = Date.now() + 5_000;
      while (!firstProbeStarted && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20));
      }
      assert.ok(firstProbeStarted, "snapshotA probe should have started");

      // Supersede with snapshotB while snapshotA's disk probe is still stalled.
      blockLookups = false;
      coordinator.syncComposition({
        documentPath: "timeline.svml",
        composition: "main",
        snapshot: snapshotB,
        rate: { numerator: 24, denominator: 1 },
        canvas: { width: 1280, height: 720 },
      });

      const bDeadline = Date.now() + 5_000;
      while (coordinator.projection("timeline.svml", "main").segments.length !== 3 && Date.now() < bDeadline) {
        await new Promise(r => setTimeout(r, 20));
      }
      assert.equal(coordinator.projection("timeline.svml", "main").segments.length, 3);
      const revB = coordinator.projection("timeline.svml", "main").revision;

      // Release the stale snapshotA probe and verify it cannot overwrite snapshotB.
      releaseFirstProbe();
      await new Promise(r => setTimeout(r, 200));
      const afterStale = coordinator.projection("timeline.svml", "main");
      assert.equal(afterStale.segments.length, 3);
      assert.equal(afterStale.revision, revB);

      coordinator.close();
    } finally {
      await cleanup();
    }
  });
});

describe("Single-channel SSE segment-cache delivery", () => {
  it("serveApplicationEventStream emits ready, then onReady initial snapshot, then live updates in strict FIFO order", () => {
    const writes: string[] = [];
    const emitter = new EventEmitter();
    let ended = false;
    const fakeResponse = Object.assign(emitter, {
      destroyed: false,
      get writableEnded() { return ended; },
      setTimeout: () => fakeResponse,
      writeHead: () => fakeResponse,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
      end: () => {
        ended = true;
        return fakeResponse;
      },
      destroy: () => {
        fakeResponse.destroyed = true;
        return fakeResponse;
      },
    }) as unknown as ServerResponse;

    let pushLive!: (event: { readonly kind: string; readonly rev: number }) => void;
    const ac = new AbortController();
    serveApplicationEventStream<{ readonly kind: string; readonly rev: number }>(
      fakeResponse,
      ac.signal,
      listener => {
        pushLive = listener;
        return () => {};
      },
      emit => {
        emit({ kind: "initial-segments", rev: 1 });
      },
    );
    pushLive({ kind: "live-segments", rev: 2 });
    ac.abort();

    assert.deepEqual(writes, [
      "event: ready\ndata: {}\n\n",
      "event: change\ndata: {\"kind\":\"initial-segments\",\"rev\":1}\n\n",
      "event: change\ndata: {\"kind\":\"live-segments\",\"rev\":2}\n\n",
    ]);
  });

  it("Studio.tsx receives renderSegments exclusively from the SSE stream (no competing HTTP route or writer)", async () => {
    const studioSrc = await readFile(
      join(import.meta.dirname, "../../studio/src/browser/nle/Studio.tsx"),
      "utf8",
    );
    const adapterSrc = await readFile(
      join(import.meta.dirname, "../src/session/node-adapter.ts"),
      "utf8",
    );
    assert.equal(studioSrc.includes("readPreviewSegments"), false);
    assert.equal(adapterSrc.includes("/api/preview/segments"), false);
    assert.equal(studioSrc.includes('event.scope === "segment-cache"'), true);
  });

  it("real HTTP serveApplicationEventStream delivers >64 KiB onReady and live payloads without killing healthy sockets", async () => {
    const bigInitial = {
      scope: "segment-cache",
      revision: 1,
      segments: Array.from({ length: 120 }, (_, i) => ({
        index: i,
        start: i * 120,
        end: (i + 1) * 120,
        state: "clean",
        hash: `${i}`.padStart(64, "a"),
        padding: "x".repeat(600),
      })),
    };
    assert.ok(JSON.stringify(bigInitial).length > 64 * 1024, "fixture must exceed Node 16 KiB highWaterMark");

    const bigLive = {
      scope: "segment-cache",
      revision: 2,
      segments: bigInitial.segments.slice(0, 70),
    };
    assert.ok(JSON.stringify(bigLive).length > 32 * 1024);

    let pushLive: ((event: unknown) => void) | undefined;
    const shutdown = new AbortController();
    const server = createServer((_req, res) => {
      serveApplicationEventStream(
        res,
        shutdown.signal,
        listener => {
          pushLive = listener;
          return () => { pushLive = undefined; };
        },
        emit => {
          emit(bigInitial);
        },
      );
    });

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const receivedEvents: Array<{ readonly event: string; readonly data: string }> = [];
      await new Promise<void>((resolve, reject) => {
        const req = httpGet(`http://127.0.0.1:${addr.port}/api/events`, res => {
          assert.equal(res.statusCode, 200);
          res.setEncoding("utf8");
          let buffer = "";
          let pushed = false;
          res.on("data", (chunk: string) => {
            buffer += chunk;
            let sep: number;
            while ((sep = buffer.indexOf("\n\n")) !== -1) {
              const block = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              const eventLine = block.split("\n").find(l => l.startsWith("event: "));
              const dataLine = block.split("\n").find(l => l.startsWith("data: "));
              if (eventLine && dataLine) {
                receivedEvents.push({
                  event: eventLine.slice("event: ".length),
                  data: dataLine.slice("data: ".length),
                });
              }
            }
            if (!pushed && receivedEvents.length >= 2 && pushLive) {
              pushed = true;
              pushLive(bigLive);
            }
            if (receivedEvents.length >= 3) {
              req.destroy();
              resolve();
            }
          });
          res.on("error", reject);
          res.on("end", () => {
            if (receivedEvents.length < 3) {
              reject(new Error(`SSE stream ended prematurely after ${receivedEvents.length} events`));
            }
          });
        });
        req.on("error", err => {
          if (receivedEvents.length >= 3) resolve();
          else reject(err);
        });
      });

      assert.equal(receivedEvents.length, 3);
      assert.equal(receivedEvents[0]!.event, "ready");
      assert.equal(receivedEvents[1]!.event, "change");
      assert.equal(JSON.parse(receivedEvents[1]!.data).revision, 1);
      assert.equal(JSON.parse(receivedEvents[1]!.data).segments.length, 120);
      assert.equal(receivedEvents[2]!.event, "change");
      assert.equal(JSON.parse(receivedEvents[2]!.data).revision, 2);
    } finally {
      shutdown.abort();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("serveApplicationEventStream still destroys genuinely stalled clients after drainTimeoutMs", async () => {
    const emitter = new EventEmitter();
    let destroyed = false;
    const fakeResponse = Object.assign(emitter, {
      get destroyed() { return destroyed; },
      writableEnded: false,
      writableLength: 20_000,
      setTimeout: () => fakeResponse,
      writeHead: () => fakeResponse,
      flushHeaders: () => {},
      write: () => false, // Always backpressured, never emits "drain"
      end: () => fakeResponse,
      destroy: () => {
        destroyed = true;
        emitter.emit("close");
        return fakeResponse;
      },
    }) as unknown as ServerResponse;

    const ac = new AbortController();
    serveApplicationEventStream<{ readonly big: string }>(
      fakeResponse,
      ac.signal,
      () => () => {},
      emit => { emit({ big: "y".repeat(20_000) }); },
      { drainTimeoutMs: 40, maxBufferedBytes: 1_000_000 },
    );

    // Must NOT destroy synchronously on the first >16 KiB write
    assert.equal(destroyed, false);
    await new Promise(resolve => setTimeout(resolve, 90));
    // Must destroy once drain never arrives within drainTimeoutMs
    assert.equal(destroyed, true);
    ac.abort();
  });
});
