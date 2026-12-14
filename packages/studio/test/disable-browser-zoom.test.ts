import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isBrowserZoomKeyEvent, shouldPreventBrowserZoomWheel } from "../src/browser/useDisableBrowserZoom.js";

describe("useDisableBrowserZoom predicates", () => {
  it("detects Ctrl/Cmd zoom keyboard shortcuts without catching plain keys or AltGr combos", () => {
    const base = { ctrlKey: false, metaKey: false, altKey: false, key: "", code: "" };
    assert.equal(isBrowserZoomKeyEvent({ ...base, ctrlKey: true, key: "+", code: "Equal" }), true);
    assert.equal(isBrowserZoomKeyEvent({ ...base, ctrlKey: true, key: "=", code: "Equal" }), true);
    assert.equal(isBrowserZoomKeyEvent({ ...base, ctrlKey: true, key: "-", code: "Minus" }), true);
    assert.equal(isBrowserZoomKeyEvent({ ...base, ctrlKey: true, key: "0", code: "Digit0" }), true);
    assert.equal(isBrowserZoomKeyEvent({ ...base, metaKey: true, key: "+", code: "NumpadAdd" }), true);
    assert.equal(isBrowserZoomKeyEvent({ ...base, metaKey: true, key: "-", code: "NumpadSubtract" }), true);
    assert.equal(isBrowserZoomKeyEvent({ ...base, metaKey: true, key: "0", code: "Numpad0" }), true);

    assert.equal(isBrowserZoomKeyEvent({ ...base, key: "+", code: "Equal" }), false);
    assert.equal(isBrowserZoomKeyEvent({ ...base, key: "-", code: "Minus" }), false);
    assert.equal(isBrowserZoomKeyEvent({ ...base, key: "0", code: "Digit0" }), false);
    assert.equal(isBrowserZoomKeyEvent({ ...base, ctrlKey: true, altKey: true, key: "=", code: "Equal" }), false);
    assert.equal(isBrowserZoomKeyEvent({ ...base, ctrlKey: true, key: "z", code: "KeyZ" }), false);
  });

  it("detects Ctrl/Cmd wheel and trackpad pinch zoom events while allowing regular scroll", () => {
    assert.equal(shouldPreventBrowserZoomWheel({ ctrlKey: true, metaKey: false }), true);
    assert.equal(shouldPreventBrowserZoomWheel({ ctrlKey: false, metaKey: true }), true);
    assert.equal(shouldPreventBrowserZoomWheel({ ctrlKey: false, metaKey: false }), false);
  });
});
