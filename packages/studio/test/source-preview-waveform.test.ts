import assert from "node:assert/strict";
import test from "node:test";
import { encodePreviewBlocks } from "@hypit/nle/session/shared";
import { mediaPreviewSampleRate, waveformPeaksPerBlock } from "@hypit/media";
import {
  configurePreviewFallbackResolver,
  createPreviewDemandSession,
  readCachedPreviewBlocks,
} from "../src/browser/shared/source-preview.js";
import { selectWaveformTier } from "../src/browser/shared/waveform.js";

function makeWaveformResponse(spp: number, blockIndex: number): Response {
  const blockSamples = spp * waveformPeaksPerBlock;
  const startTicks = blockIndex * blockSamples;
  const endTicks = (blockIndex + 1) * blockSamples;
  const envelope = {
    sampleRate: mediaPreviewSampleRate,
    sampleCount: blockSamples,
    samplesPerPeak: spp,
    peaks: Array.from({ length: waveformPeaksPerBlock }, () => 0.75),
  };
  const payload = encodePreviewBlocks([{
    range: {
      start: { ticks: String(startTicks), timeBase: { numerator: 1, denominator: mediaPreviewSampleRate } },
      end: { ticks: String(endTicks), timeBase: { numerator: 1, denominator: mediaPreviewSampleRate } },
    },
    samplesPerPeak: spp,
    mediaType: "application/json",
    bytes: new TextEncoder().encode(JSON.stringify(envelope)),
  }]);
  return new Response(new Uint8Array(payload), {
    status: 200,
    headers: { "content-type": "application/octet-stream" },
  });
}

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

test("multi-tier waveform blocks (>512 total) never evict clip 1 (0..70s) or leave a vertical cliff", async () => {
  configurePreviewFallbackResolver(() => "http://127.0.0.1/api/previews");
  const fetchedUrls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetchedUrls.push(urlStr);
    const url = new URL(urlStr);
    const spp = Number(url.searchParams.get("spp"));
    const block = Number(url.searchParams.get("block"));
    return makeWaveformResponse(spp, block);
  }) as typeof fetch;

  try {
    const source = { media: "assets/score/score.media.json", generation: 1, version: "v1-night-diver" };
    let updates = 0;
    const session = createPreviewDemandSession(() => { updates += 1; });

    // Load >600 waveform blocks across multiple zoom levels (previously >512 truncated index < oldest = 0..150s)
    const tiers: readonly { readonly spp: number; readonly count: number }[] = [
      { spp: 64, count: 300 },
      { spp: 128, count: 160 },
      { spp: 256, count: 90 },
      { spp: 512, count: 50 },
      { spp: 2048, count: 12 },
    ];
    for (const { spp, count } of tiers) {
      // Load in chunks of 64 blocks like the timeline does
      for (let start = 0; start < count; start += 64) {
        const blocks = Array.from({ length: Math.min(64, count - start) }, (_, i) => start + i);
        session.sync([{ source, selection: { preset: "waveform", samplesPerPeak: spp, blocks }, priority: "waveform" }]);
        await flushMicrotasks(8);
      }
    }

    assert.ok(updates > 0, "expected update notifications");
    const cached = readCachedPreviewBlocks(source, { preset: "waveform", samplesPerPeak: 512, blocks: [0] });
    assert.ok(cached.length >= 600, `expected all 612 multi-tier waveform blocks retained, got ${cached.length}`);

    // Clip 1 (0..70.47s) MUST have complete coverage
    const clip1Tier = selectWaveformTier(cached, 0, 70.47);
    assert.ok(clip1Tier !== undefined, "clip 1 (0..70.47s) must have a valid waveform tier");
    assert.ok(clip1Tier.tiles.has(0), "clip 1 tile 0 (start of song) must not be evicted");

    // Clip 2 (138.79..203.08s) MUST also have complete coverage including its left edge
    const clip2Tier = selectWaveformTier(cached, 138.79, 203.08);
    assert.ok(clip2Tier !== undefined, "clip 2 (138.79..203.08s) must have a valid waveform tier");
    const clip2FirstTile = Math.floor(138.79 * mediaPreviewSampleRate / (clip2Tier.resolution * waveformPeaksPerBlock));
    assert.ok(clip2Tier.tiles.has(clip2FirstTile), "clip 2 left edge tile must not be evicted");

    session.dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("when waveform cache exceeds 4096 blocks, actively demanded blocks are protected and evicted blocks can re-fetch", async () => {
  configurePreviewFallbackResolver(() => "http://127.0.0.1/api/previews");
  const fetchCounts = new Map<string, number>();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(urlStr);
    const spp = Number(url.searchParams.get("spp"));
    const block = Number(url.searchParams.get("block"));
    const k = `${spp}:${block}`;
    fetchCounts.set(k, (fetchCounts.get(k) ?? 0) + 1);
    return makeWaveformResponse(spp, block);
  }) as typeof fetch;

  try {
    const source = { media: "assets/score/huge.media.json", generation: 2, version: "v1-huge" };
    const session = createPreviewDemandSession(() => {});

    // Demand block 0 at spp=512 and keep it demanded while pushing >4100 blocks at spp=16
    const protectedSpec = {
      source,
      selection: { preset: "waveform" as const, samplesPerPeak: 512, blocks: [0, 1, 2] },
      priority: "waveform" as const,
    };
    // Also load an unprotected block (spp=1024, block=0) early so it becomes oldest LRU candidate
    session.sync([
      protectedSpec,
      { source, selection: { preset: "waveform", samplesPerPeak: 1024, blocks: [0] }, priority: "waveform" },
    ]);
    await flushMicrotasks(8);
    assert.equal(fetchCounts.get("1024:0"), 1);

    // Push 4160 blocks at spp=16 in batches of 64 while keeping protectedSpec demanded (and dropping spp=1024 demand)
    for (let start = 0; start < 4160; start += 64) {
      const blocks = Array.from({ length: 64 }, (_, i) => start + i);
      session.sync([
        protectedSpec,
        { source, selection: { preset: "waveform", samplesPerPeak: 16, blocks }, priority: "waveform" },
      ]);
      await flushMicrotasks(4);
    }

    const cached = readCachedPreviewBlocks(source, protectedSpec.selection);
    assert.ok(cached.length <= 4096, `cache should stay bounded around 4096, got ${cached.length}`);
    // Actively demanded blocks [0, 1, 2] at spp=512 must still be present
    const protectedPresent = cached.filter(b => b.samplesPerPeak === 512);
    assert.equal(protectedPresent.length, 3, "actively demanded waveform blocks must never be evicted");
    // Unprotected oldest block 1024:0 should have been evicted by LRU
    const evictedPresent = cached.filter(b => b.samplesPerPeak === 1024);
    assert.equal(evictedPresent.length, 0, "oldest non-demanded block should be evicted");

    // Re-demanding 1024:0 must cleanly re-fetch (not deadlocked by stale attempted set!)
    session.sync([
      protectedSpec,
      { source, selection: { preset: "waveform", samplesPerPeak: 1024, blocks: [0] }, priority: "waveform" },
    ]);
    await flushMicrotasks(8);
    assert.equal(fetchCounts.get("1024:0"), 2, "evicted block must re-fetch cleanly when demanded again");

    session.dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
