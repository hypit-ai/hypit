import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApplicationForegroundLeasePayload } from "../src/browser/api.js";
import {
  createForegroundActivityController,
  FOREGROUND_INTERACTION_COOLDOWN_MS,
} from "../src/browser/useForegroundActivityLease.js";

describe("createForegroundActivityController", () => {
  it("stays silent while idle and emits busy/cooldown transitions for pointer drags and multi-touch", () => {
    const events: ApplicationForegroundLeasePayload[] = [];
    let clock = 1_000;
    const ctrl = createForegroundActivityController({
      leaseId: "studio-ui:tab1",
      send: payload => events.push(payload),
      now: () => clock,
    });

    // No interaction -> zero lease messages (background idle prerender stays active).
    assert.deepEqual(events, []);

    // Pointer drag begins -> immediately preempts background work.
    ctrl.onPointerDown(1);
    assert.deepEqual(events, [{ leaseId: "studio-ui:tab1", busy: true }]);

    // Additional pointer down or wheel during drag does not emit redundant requests.
    ctrl.onPointerDown(2);
    ctrl.onDiscreteActivity();
    assert.equal(events.length, 1);

    // Releasing one pointer while another is still down keeps busy held.
    ctrl.onPointerEnd(1);
    assert.equal(events.length, 1);

    // Releasing the final pointer transitions to cooldown so prerender resumes once idle.
    clock += 500;
    ctrl.onPointerEnd(2);
    assert.deepEqual(events, [
      { leaseId: "studio-ui:tab1", busy: true },
      { leaseId: "studio-ui:tab1", busy: false, cooldownMs: FOREGROUND_INTERACTION_COOLDOWN_MS },
    ]);
  });

  it("throttles continuous wheel/keyboard pulses and releases immediately on interrupt or dispose", () => {
    const events: ApplicationForegroundLeasePayload[] = [];
    let clock = 1_000;
    const ctrl = createForegroundActivityController({
      leaseId: "studio-ui:tab2",
      send: payload => events.push(payload),
      now: () => clock,
      throttleMs: 400,
    });

    // Dispose without ever interacting is a no-op.
    ctrl.dispose();
    assert.deepEqual(events, []);

    // Wheel pulse 1 emits immediately; events within 400ms are throttled.
    ctrl.onDiscreteActivity();
    clock += 100;
    ctrl.onDiscreteActivity();
    clock += 299;
    ctrl.onDiscreteActivity();
    assert.deepEqual(events, [
      { leaseId: "studio-ui:tab2", busy: false, cooldownMs: FOREGROUND_INTERACTION_COOLDOWN_MS },
    ]);

    // After 400ms, next wheel/key event extends cooldown.
    clock += 1;
    ctrl.onDiscreteActivity();
    assert.equal(events.length, 2);

    // Tab blur / hidden releases immediately and resets state.
    ctrl.onInterrupt();
    assert.deepEqual(events.at(-1), { leaseId: "studio-ui:tab2", release: true });

    // Duplicate interrupt/dispose is a no-op once released.
    ctrl.onInterrupt();
    ctrl.dispose();
    assert.equal(events.length, 3);
  });
});
