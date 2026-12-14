import assert from "node:assert/strict";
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
});
