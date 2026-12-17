import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalAudioMixdownStore } from "../dist/audio-mixdown-store.js";

const sec = (n) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 1 } });

function makeSlowAudioProgram(durationSec) {
  return {
    domain: {
      origin: sec(0),
      duration: sec(durationSec),
    },
    sampleRate: 48000,
    channels: 2,
    nodes: {
      src: { kind: "silence", id: "src" },
      proc: {
        kind: "process",
        id: "proc",
        inputs: { main: "src" },
        program: {
          filter: "{{input:main}}loudnorm=I=-14:TP=-1:LRA=11{{output}}",
          controls: {},
        },
      },
    },
    root: "proc",
  };
}

test("LocalAudioMixdownStore keeps mode=prewarm slices cancellable via cancelIdle while mode=demand survives", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "hypit-audio-prewarm-mode-"));
  const store = new LocalAudioMixdownStore({ directory: join(workDir, "mixdowns") });
  try {
    // 60s loudnorm program stays active long enough to observe mid-stream cancelIdle().
    const program = makeSlowAudioProgram(60);

    // 1. Speculative prewarm read MUST NOT mark the background stream as demanded,
    // so switching timelines (`cancelIdle`) aborts it cleanly.
    // Request a tail slice (58s..60s) so FFmpeg cannot finish writing it before cancelIdle() fires.
    const prewarmRead = store.readWav16Slice(
      "scope-a",
      program,
      { start: sec(58), end: sec(60) },
      { mode: "prewarm" },
    );
    const prewarmOutcome = prewarmRead.then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );
    await new Promise(r => setTimeout(r, 50));
    await store.cancelIdle("scope-a");
    const prewarmResult = await prewarmOutcome;
    assert.equal(prewarmResult.ok, false, "mode=prewarm slice read must abort when cancelIdle() is called");
    assert.ok(
      prewarmResult.error instanceof Error
        && (prewarmResult.error.name === "AbortError" || /cancelled|abort/iu.test(prewarmResult.error.message)),
      `expected AbortError from cancelIdle(), got ${String(prewarmResult.error)}`,
    );

    // 2. Real playback demand (`mode: "demand"`, default) MUST survive cancelIdle().
    const shortProgram = makeSlowAudioProgram(2);
    const demandRead = store.readWav16Slice(
      "scope-a",
      shortProgram,
      { start: sec(0), end: sec(1) },
      { mode: "demand" },
    );
    await new Promise(r => setTimeout(r, 80));
    await store.cancelIdle("scope-a");
    const wav = await demandRead;
    assert.ok(wav instanceof Uint8Array && wav.byteLength > 44, "mode=demand slice must survive cancelIdle()");
  } finally {
    await store.close();
    await rm(workDir, { recursive: true, force: true });
  }
});
