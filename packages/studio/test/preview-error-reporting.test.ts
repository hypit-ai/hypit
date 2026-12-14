import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { shouldWaitForPreviewPrep } from "../src/browser/nle/useProgrammePreview.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("preview error reporting", () => {
  it("disables preparation timeout waiting as soon as a real render error is recorded", () => {
    assert.equal(shouldWaitForPreviewPrep({
      seeking: true,
      scrubbing: false,
      generation: "gen-1",
      ready: false,
      deviceStatus: undefined,
      failure: undefined,
    }), true);

    assert.equal(shouldWaitForPreviewPrep({
      seeking: true,
      scrubbing: false,
      generation: "gen-1",
      ready: false,
      deviceStatus: undefined,
      failure: "Component track/item:canvas failed during render at frame 246: Cannot read properties of undefined (reading '0')",
    }), false);

    assert.equal(shouldWaitForPreviewPrep({
      seeking: true,
      scrubbing: false,
      generation: "gen-1",
      ready: true,
      deviceStatus: undefined,
      failure: undefined,
    }), false);

    assert.equal(shouldWaitForPreviewPrep({
      seeking: true,
      scrubbing: false,
      generation: "gen-1",
      ready: false,
      deviceStatus: { state: "recovering", message: "recovering" },
      failure: undefined,
    }), false);
  });

  it("renders programme failure directly in the preview overlay rather than masking with timeout", () => {
    const hookSource = readFileSync(resolve(here, "../src/browser/nle/useProgrammePreview.ts"), "utf8");
    const studioSource = readFileSync(resolve(here, "../src/browser/nle/Studio.tsx"), "utf8");
    assert.match(hookSource, /shouldWaitForPreviewPrep\(/);
    assert.match(hookSource, /installErrorRemounted/);
    assert.match(studioSource, /programme\.deviceStatus !== undefined \|\| programme\.failure !== undefined/);
    assert.match(studioSource, /programme\.failureFrame/);
  });
});
