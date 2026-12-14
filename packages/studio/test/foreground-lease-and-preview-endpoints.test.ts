import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openApplicationHost, type ApplicationMediaRuntime } from "@hypit/application";
import { openNodeApplicationServer } from "@hypit/application/node";

describe("Single-owner foreground lease & split NLE preview endpoints", () => {
  it("POST /api/application/foreground-lease forwards releaseAuxiliary and release to the single ApplicationMediaRuntime", async () => {
    const busyCalls: { leaseId: string; busy: boolean; cooldownMs?: number; releaseAuxiliary?: boolean }[] = [];
    const released: string[] = [];
    const runtime: ApplicationMediaRuntime = {
      hardwareProfile: async () => ({ platform: "darwin", videoEncoder: "libx264", hardwareEncoder: false }),
      clearProjectCache: async () => {},
      setForegroundBusy: (leaseId, busy, cooldownMs, options) => {
        busyCalls.push({
          leaseId,
          busy,
          ...(cooldownMs === undefined ? {} : { cooldownMs }),
          ...(options?.releaseAuxiliary === undefined ? {} : { releaseAuxiliary: options.releaseAuxiliary }),
        });
      },
      releaseForegroundLease: leaseId => { released.push(leaseId); },
      close: async () => {},
    };
    const host = openApplicationHost({
      projects: {
        identify: async () => { throw new Error("unused"); },
        open: async () => { throw new Error("unused"); },
      },
      runtime,
    });
    const token = "hypit-test-token-0123456789abcdef0123456789abcdef";
    const server = openNodeApplicationServer({ application: host, products: [], release: "test", port: 0, token });
    const bound = await server.listen();
    try {
      const post = async (payload: unknown) => {
        const res = await fetch(`${bound.origin}/api/application/foreground-lease`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 200);
      };

      await post({ leaseId: "nle-preview:tab-1", busy: true, releaseAuxiliary: true });
      await post({ leaseId: "nle-preview:tab-1", busy: false, cooldownMs: 1500 });
      await post({ leaseId: "nle-preview:tab-1", release: true });

      assert.deepEqual(busyCalls, [
        { leaseId: "nle-preview:tab-1", busy: true, releaseAuxiliary: true },
        { leaseId: "nle-preview:tab-1", busy: false, cooldownMs: 1500 },
      ]);
      assert.deepEqual(released, ["nle-preview:tab-1"]);
    } finally {
      await server.close();
      await host.close();
    }
  });

  it("removes the overloaded /api/preview/lease grab-bag across nle and studio", async () => {
    const adapterSrc = await readFile(join(import.meta.dirname, "../../nle/src/session/node-adapter.ts"), "utf8");
    const hostSrc = await readFile(join(import.meta.dirname, "../../nle/src/session/host.ts"), "utf8");
    const nleApiSrc = await readFile(join(import.meta.dirname, "../src/browser/nle/api.ts"), "utf8");
    const previewHookSrc = await readFile(join(import.meta.dirname, "../src/browser/nle/useProgrammePreview.ts"), "utf8");

    assert.equal(adapterSrc.includes("/api/preview/lease"), false);
    assert.equal(adapterSrc.includes("/api/preview/playhead"), true);
    assert.equal(adapterSrc.includes("/api/preview/cache/clear"), true);
    assert.equal(hostSrc.includes("updatePreviewLease"), false);
    assert.equal(nleApiSrc.includes("updatePreviewLease"), false);
    assert.equal(previewHookSrc.includes("updatePreviewLease"), false);
    assert.equal(previewHookSrc.includes("updateApplicationForegroundLease"), true);
  });
});
