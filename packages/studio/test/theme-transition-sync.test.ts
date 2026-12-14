import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("Single-owner Studio theme transition sync for 2D canvases", () => {
  it("notifies preview-theme subscribers during and after the 160ms --studio-theme-weight animation so canvases never stay inverted", async () => {
    const origDocument = (globalThis as { document?: unknown }).document;
    const origGetComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
    const origCSS = (globalThis as { CSS?: unknown }).CSS;
    const origRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    const origCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;

    let currentWeight = "0%";
    let resolveFinished!: () => void;
    let animationCancelled = false;
    const rafQueue: Array<{ id: number; fn: FrameRequestCallback }> = [];
    let nextRafId = 1;

    const attrs = new Map<string, string>();
    const root = {
      dataset: { theme: "light" as string | undefined },
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      animate: (_keyframes: unknown) => {
        // At t=0ms of the animation, computed weight is STILL the old value ("0%" = light)!
        return {
          finished: new Promise<void>(resolve => { resolveFinished = resolve; }),
          cancel: () => {
            animationCancelled = true;
            // Once cancelled after animation finishes, CSS rule `[data-theme="dark"]` takes over at 100%.
            currentWeight = root.dataset.theme === "dark" ? "100%" : "0%";
          },
        };
      },
    };

    (globalThis as { document?: unknown }).document = {
      documentElement: root,
      visibilityState: "visible",
    };
    (globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({
      getPropertyValue: (prop: string) => (prop === "--studio-theme-weight" ? currentWeight : ""),
    });
    (globalThis as { CSS?: unknown }).CSS = { registerProperty: () => {} };
    (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (fn: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, fn });
      return id;
    };
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = (id: number) => {
      const idx = rafQueue.findIndex(item => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    };

    try {
      const { applyStudioTheme } = await import("../src/browser/shared/theme.js");
      const { subscribePreviewThemeRevision } = await import("../src/browser/shared/preview-theme.js");

      const sampledWeights: string[] = [];
      const unsubscribe = subscribePreviewThemeRevision(() => {
        sampledWeights.push(currentWeight);
      });

      // Toggle Light -> Dark with 160ms animation.
      applyStudioTheme("dark", { animate: true });

      // Simulate mid-animation frame at 50%.
      currentWeight = "50%";
      const firstTick = rafQueue.shift();
      assert.ok(firstTick !== undefined, "must schedule rAF sync during animation");
      firstTick.fn(80);
      assert.equal(sampledWeights.at(-1), "50%", "canvas must sample interpolated color mid-animation");

      // Animation finishes -> cancels Web Animation -> settles at final 100% dark!
      resolveFinished();
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(animationCancelled, true);
      assert.equal(
        sampledWeights.at(-1),
        "100%",
        "canvas MUST receive a final notification AFTER animation.cancel() so it samples the resting 100% dark theme",
      );

      unsubscribe();
    } finally {
      if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDocument;
      if (origGetComputedStyle === undefined) delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
      else (globalThis as { getComputedStyle?: unknown }).getComputedStyle = origGetComputedStyle;
      if (origCSS === undefined) delete (globalThis as { CSS?: unknown }).CSS;
      else (globalThis as { CSS?: unknown }).CSS = origCSS;
      if (origRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      else (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = origRaf;
      if (origCancelRaf === undefined) delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
      else (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = origCancelRaf;
    }
  });
});
