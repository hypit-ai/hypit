import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LocalDiskCacheQuotaManager } from "../src/disk-cache-quota.js";

async function writeSizedFile(filePath: string, bytes: number, ageMs: number): Promise<void> {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, Buffer.alloc(bytes, 0x41));
  const at = new Date(Date.now() - ageMs);
  await utimes(filePath, at, at);
}

describe("LocalDiskCacheQuotaManager single-owner global LRU eviction", () => {
  it("evicts oldest render-segments paired metadata+media across multiple project scopes and removes orphaned JSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "hypit-quota-seg-"));
    try {
      const segRoot = join(root, "render-segments");
      const scopeA = join(segRoot, "closed-project-a");
      const scopeB = join(segRoot, "active-project-b");
      await mkdir(scopeA, { recursive: true });
      await mkdir(scopeB, { recursive: true });

      const now = Date.now();
      // Oldest segment in a closed project (1000 bytes media)
      await writeSizedFile(join(scopeA, "old.mp4"), 1000, 60_000);
      await writeFile(join(scopeA, "old.json"), JSON.stringify({ fileName: "old.mp4", bytes: 1000, updatedAt: now - 60_000 }));
      await utimes(join(scopeA, "old.json"), new Date(now - 60_000), new Date(now - 60_000));

      // Newer segment in active project (1000 bytes media)
      await writeSizedFile(join(scopeB, "new.mp4"), 1000, 1_000);
      await writeFile(join(scopeB, "new.json"), JSON.stringify({ fileName: "new.mp4", bytes: 1000, updatedAt: now - 1_000 }));
      await utimes(join(scopeB, "new.json"), new Date(now - 1_000), new Date(now - 1_000));

      // Orphan metadata referencing missing media file
      await writeFile(join(scopeA, "orphan.json"), JSON.stringify({ fileName: "missing.mp4", bytes: 500, updatedAt: now }));

      const quota = new LocalDiskCacheQuotaManager({
        renderSegments: { directory: segRoot, maxBytes: 1500 },
        allowSmallQuotaForTest: true,
        sweepDebounceMs: 0,
      });
      await quota.enforceNow("render-segments");
      quota.close();

      assert.equal(existsSync(join(scopeA, "orphan.json")), false, "orphan metadata must be removed");
      assert.equal(existsSync(join(scopeA, "old.mp4")), false, "oldest closed-project segment must be evicted");
      assert.equal(existsSync(join(scopeA, "old.json")), false, "paired metadata of evicted segment must be removed");
      assert.equal(existsSync(join(scopeB, "new.mp4")), true, "newest active-project segment must remain");
      assert.equal(existsSync(join(scopeB, "new.json")), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces a single global LRU budget across ALL projects for picture-previews and media-proxies (including unopened projects)", async () => {
    const root = await mkdtemp(join(tmpdir(), "hypit-quota-global-"));
    try {
      const previewsRoot = join(root, "picture-previews");
      const proxiesRoot = join(root, "media-proxies");
      const remuxRoot = join(root, "render-remux");

      // Closed project A has older preview PNGs; active project B has newer preview PNGs.
      const oldPreview = join(previewsRoot, "closed-project-a", "aa", "a-0.png");
      const newPreview = join(previewsRoot, "active-project-b", "bb", "b-0.png");
      await writeSizedFile(oldPreview, 1000, 120_000);
      await writeSizedFile(newPreview, 1000, 1_000);

      // Media proxies across two projects
      const oldProxy = join(proxiesRoot, "closed-project-a", "proxy-old.mp4");
      const newProxy = join(proxiesRoot, "active-project-b", "proxy-new.mp4");
      await writeSizedFile(oldProxy, 1000, 120_000);
      await writeSizedFile(newProxy, 1000, 1_000);

      // Remux cache files
      const oldRemux = join(remuxRoot, "old.mp4");
      const newRemux = join(remuxRoot, "new.mp4");
      await writeSizedFile(oldRemux, 1000, 120_000);
      await writeSizedFile(newRemux, 1000, 1_000);

      // Source previews (waveforms, filmstrips, posters) as 64-hex directories across projects
      const sourcePreviewsRoot = join(root, "source-previews");
      const oldHashDir = join(sourcePreviewsRoot, "closed-project-a", "a".repeat(64));
      const newHashDir = join(sourcePreviewsRoot, "active-project-b", "b".repeat(64));
      await writeSizedFile(join(oldHashDir, "samples.json"), 100, 120_000);
      await writeSizedFile(join(oldHashDir, "preview.bin"), 1000, 120_000);
      await utimes(oldHashDir, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
      await writeSizedFile(join(newHashDir, "samples.json"), 100, 1_000);
      await writeSizedFile(join(newHashDir, "preview.bin"), 1000, 1_000);
      await utimes(newHashDir, new Date(Date.now() - 1_000), new Date(Date.now() - 1_000));

      const quota = new LocalDiskCacheQuotaManager({
        picturePreviews: { directory: previewsRoot, maxBytes: 1500 },
        mediaProxies: { directory: proxiesRoot, maxBytes: 1500 },
        renderRemux: { directory: remuxRoot, maxBytes: 1500 },
        sourcePreviews: { directory: sourcePreviewsRoot, maxBytes: 3000 },
        allowSmallQuotaForTest: true,
        sweepDebounceMs: 0,
      });
      await quota.enforceNow();
      quota.close();

      assert.equal(existsSync(oldPreview), false, "closed project preview PNG must be evicted under global quota");
      assert.equal(existsSync(newPreview), true);
      assert.equal(existsSync(oldProxy), false, "closed project media proxy must be evicted under global quota");
      assert.equal(existsSync(newProxy), true);
      assert.equal(existsSync(oldRemux), false, "stale remux file must be evicted under global quota");
      assert.equal(existsSync(newRemux), true);
      assert.equal(existsSync(oldHashDir), false, "closed project source-previews directory must be evicted atomically under global quota");
      assert.equal(existsSync(newHashDir), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes duplicated per-store and per-project eviction loops from segment-store.ts, rendered-picture-previews.ts, and source-previews.ts", async () => {
    const segSrc = await readFile(join(import.meta.dirname, "../src/segment-store.ts"), "utf8");
    const previewSrc = await readFile(join(import.meta.dirname, "../../nle/src/session/rendered-picture-previews.ts"), "utf8");
    const sourcePreviewsSrc = await readFile(join(import.meta.dirname, "../src/media/source-previews.ts"), "utf8");
    assert.equal(segSrc.includes("#enforceQuota"), false);
    assert.equal(previewSrc.includes("#scheduleDiskSweep"), false);
    assert.equal(previewSrc.includes("diskCacheBudget"), false);
    assert.equal(sourcePreviewsSrc.includes("#prune"), false);
    assert.equal(sourcePreviewsSrc.includes("#schedulePrune"), false);
    assert.equal(segSrc.includes("LocalDiskCacheQuotaManager"), true);
  });
});
