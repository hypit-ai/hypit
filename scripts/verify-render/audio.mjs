/**
 * Dimension 6 — `audio`:
 * Pure audio-only multi-format export (WAV-24, FLAC, MP3, AAC) + DSP chain + 4 bus stems
 * with ZERO Chromium launches, nested composition separated Picture/Audio presents + sends +
 * bus sidechain ducking, sample-accurate rational audio hold & cycle loop hold, delayed clip
 * `audio-fine#pitch` duration exactness, WebAudio vs server-wav routing + declarative `staticGain`
 * / `animatedStages` / audio-only incremental cache reuse, and closed-GOP vs Open-GOP B-frame
 * Smart Render A-V sync (`start_time === 0.000s`).
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  assert,
  audioMediaItem,
  brightCentroidX,
  decodeAudioF32Mono,
  decodeFrameRgb24,
  ffmpeg,
  fullFrame,
  linearMap,
  mediaItem,
  probeAudioVolume,
  probeMedia,
  sec,
  writeRgbSequence,
} from "./harness.mjs";

export const DIMENSION = {
  id: "audio",
  title: "AudioGraph DSP, Stems, Sample-Accurate Hold, Routing & B-Frame A-V Sync",
  checks: [
    "audio-only-formats-and-stems",
    "nested-av-bus-hold-and-pitch",
    "routing-and-incremental-cache",
    "bframe-smart-render-av-sync",
  ],
};

export async function runAudioDimension(ctx) {
  const { pkgs, host, delivery, renderRuntime, mediaDir, assets } = ctx;
  const {
    applyNleTransaction,
    diffPictureProgramState,
    NleCompilationCache,
    openNleStudioProductSession,
    prepareNleCompilation,
  } = pkgs;

  // ---------------------------------------------------------------------------
  // 1. audio-only-formats-and-stems: 4 formats (WAV-24, FLAC, MP3, AAC) + DSP +
  //    [0.5s, 1.5s) I/O range + 4 bus stems -> MUST launch ZERO Chromium instances
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("audio", "audio-only-formats-and-stems")) {
    const t0 = performance.now();
    await ctx.ensureMedia("classicAv");
    const warmBefore = renderRuntime.warmWorkerStats();

    await ctx.writeTimeline("timeline-audio-stems.svml", {
      id: "audio-stems", name: "audio-stems", width: 1280, height: 720,
      pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("av", assets.classicAv, 0, 2)] }],
      audioTracks: [
        {
          kind: "audio", id: "a-voice", enabled: true, audioBus: "dialogue", gain: 0.9,
          sends: [{ to: "aux-reverb", gain: 0.35 }],
          processes: [
            { id: "p-denoise", operator: { package: "@hypit.core/audio-fine", symbol: "denoise" }, enabled: true, parameters: { reductionDb: 10, noiseFloorDb: -48, gateThresholdDb: -60 } },
            { id: "p-eq", operator: { package: "@hypit.core/audio-fine", symbol: "eq" }, enabled: true, parameters: { eq: { lowCutHz: 85, lowGainDb: -1.5, midFreqHz: 3200, midGainDb: 3, midQ: 1.4, highGainDb: 2 } } },
            { id: "p-comp", operator: { package: "@hypit.core/audio-fine", symbol: "compressor" }, enabled: true, parameters: { compressor: { thresholdDb: -18, ratio: 4, attackMs: 12, releaseMs: 180, makeupDb: 3, mix: 100 } } },
          ],
          items: [audioMediaItem("a1", assets.classicAv, 0, 2)],
        },
        {
          kind: "audio", id: "a-music", enabled: true, audioBus: "music", gain: 0.5,
          items: [audioMediaItem("a2", assets.classicAv, 0, 2)],
        },
      ],
      audioBuses: [
        { id: "dialogue", name: "Dialogue", enabled: true, gain: 1 },
        {
          id: "music", name: "Music", enabled: true, gain: 0.7,
          processes: [{ id: "b-duck", operator: { package: "@hypit.core/audio-fine", symbol: "duck" }, enabled: true, parameters: { thresholdDb: -32, ratio: 6, attackMs: 25, releaseMs: 300 }, busInputs: { sidechain: "dialogue" } }],
        },
        {
          id: "aux-reverb", name: "Aux Reverb", enabled: true, gain: 0.6,
          processes: [{ id: "b-reverb", operator: { package: "@hypit.core/audio-fine", symbol: "reverb" }, enabled: true, parameters: { size: 60, decay: 55, damping: 5500, mix: 100 } }],
        },
        {
          id: "master", name: "Master", enabled: true, gain: 1,
          processes: [
            { id: "m-loud", operator: { package: "@hypit.core/audio-fine", symbol: "loudness" }, enabled: true, parameters: { targetLufs: -14, truePeakDb: -1, lra: 11 } },
            { id: "m-lim", operator: { package: "@hypit.core/audio-fine", symbol: "limiter" }, enabled: true, parameters: { inputGainDb: 0, ceilingDb: -1, attackMs: 5, releaseMs: 50 } },
          ],
        },
      ],
    });

    const ioRange = { start: sec(1, 2), end: sec(3, 2) };
    const formats = [
      { format: "wav-24", file: "exports/audio-only.wav", codec: "pcm_s24le", mediaType: "audio/wav" },
      { format: "flac", file: "exports/audio-only.flac", codec: "flac", mediaType: "audio/flac" },
      { format: "mp3", file: "exports/audio-only.mp3", codec: "mp3", mediaType: "audio/mpeg", bitrateKbps: 192 },
      { format: "aac", file: "exports/audio-only.m4a", codec: "aac", mediaType: "audio/mp4", bitrateKbps: 192 },
    ];
    for (const spec of formats) {
      const res = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-audio-stems.svml", destination: spec.file, range: ioRange,
        profile: { audio: { sampleRate: 48000, channels: 2, format: spec.format, ...(spec.bitrateKbps ? { bitrateKbps: spec.bitrateKbps } : {}) } },
      }), `audio.${spec.format}`);
      const p = await probeMedia(res.resource.address);
      const vol = await probeAudioVolume(res.resource.address);
      const dur = Number(p.audio?.duration ?? 0);
      assert(
        res.resource.mediaType === spec.mediaType && p.video === undefined && p.audio?.codec_name === spec.codec
        && Number(p.audio?.sample_rate) === 48000 && Number(p.audio?.channels) === 2
        && dur >= 0.95 && dur <= 1.15 && vol.maxDb > -50,
        `audio.${spec.format}: probe=${JSON.stringify(p)} vol=${JSON.stringify(vol)}`,
      );
    }

    const stemsRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-audio-stems.svml", destination: "exports/audio-stems", range: ioRange,
      profile: { stems: true, audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
    }), "audio.stems");
    const stemBuses = (stemsRes.stems ?? []).map(o => o.bus).sort();
    assert(JSON.stringify(stemBuses) === JSON.stringify(["aux-reverb", "dialogue", "master", "music"]),
      `audio.stems: unexpected bus stems ${JSON.stringify(stemBuses)}`);
    for (const out of stemsRes.stems ?? []) {
      const p = await probeMedia(out.resource.address);
      const vol = await probeAudioVolume(out.resource.address);
      assert(
        p.audio?.codec_name === "pcm_s24le" && Number(p.audio?.sample_rate) === 48000
        && Math.abs(Number(p.audio?.duration ?? 0) - 1.0) < 0.02 && vol.maxDb > -50,
        `audio.stem(${out.bus}): probe=${JSON.stringify(p.audio)} vol=${JSON.stringify(vol)}`,
      );
    }

    const warmAfter = renderRuntime.warmWorkerStats();
    assert(warmAfter.launches === warmBefore.launches,
      `audio.only: audio-only export unexpectedly launched Chromium (before=${JSON.stringify(warmBefore)} after=${JSON.stringify(warmAfter)})`);

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS audio.audio-only-formats-and-stems | 4 formats + 4 bus stems | zero Chromium | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("audio.audio-only-formats-and-stems", wallMs, { frames: 0, capture: "audio-only", encoder: "ffmpeg-audio" });
  }

  // ---------------------------------------------------------------------------
  // 2. nested-av-bus-hold-and-pitch: Nested AV composition with sends & sidechain,
  //    sample-accurate rational audio hold & cycle loop hold, delayed clip pitch duration
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("audio", "nested-av-bus-hold-and-pitch")) {
    const t0 = performance.now();
    await ctx.ensureMedia("classicAv");

    // 2a. Nested composition with separated Picture + Audio presents, sends & sidechain
    const rNested = await ctx.runExportCase({
      name: "audio-nested-bus", width: 640, height: 360, expectedFrames: 30, withAudio: true, expectAudio: true, smartRender: false,
      extraCompositions: [{
        id: "sub-av", name: "Sub AV",
        picture: { canvas: { width: 640, height: 360 }, tracks: [{ id: "sub-v1", kind: "picture", enabled: true, items: [mediaItem("sub-cv", assets.classicAv, 0, 1, { width: 640, height: 360 })] }], transitions: [] },
        audio: {
          tracks: [
            {
              kind: "audio", id: "sub-a1", enabled: true, audioBus: "dialogue", gain: 0.85,
              sends: [{ to: "aux-tone", gain: 0.3 }],
              processes: [{ id: "hp", operator: { package: "@hypit.core/audio-fine", symbol: "filter" }, enabled: true, parameters: { mode: "highpass", frequency: 120, width: 1200 } }],
              items: [audioMediaItem("sub-ca1", assets.classicAv, 0, 1)],
            },
            { kind: "audio", id: "sub-a2", enabled: true, audioBus: "music", items: [audioMediaItem("sub-ca2", assets.classicAv, 0, 1)] },
          ],
          buses: [
            { id: "dialogue", name: "Dialogue", enabled: true, gain: 1 },
            { id: "music", name: "Music", enabled: true, gain: 0.6, processes: [{ id: "duck", operator: { package: "@hypit.core/audio-fine", symbol: "duck" }, enabled: true, parameters: { thresholdDb: -32, ratio: 8, attackMs: 30, releaseMs: 400 }, busInputs: { sidechain: "dialogue" } }] },
            { id: "aux-tone", name: "Aux Tone", enabled: true, gain: 0.5, processes: [{ id: "lp", operator: { package: "@hypit.core/audio-fine", symbol: "filter" }, enabled: true, parameters: { mode: "lowpass", frequency: 1800, width: 1200 } }] },
          ],
          crossfades: [],
        },
        groups: [{ id: "sub-g1", items: ["sub-cv", "sub-ca1"] }],
      }],
      pictureTracks: [{ id: "root-v", kind: "picture", enabled: true, items: [{ id: "rv", kind: "present", source: "composition", composition: "sub-av", start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1), picture: { frame: fullFrame(640, 360) } }] }],
      audioTracks: [{ kind: "audio", id: "root-a", enabled: true, audioBus: "master", items: [{ id: "ra", kind: "present", source: "composition", composition: "sub-av", start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1) }] }],
      audioBuses: [{ id: "master", name: "Master", enabled: true, gain: 0.95, processes: [{ id: "mg", operator: { package: "@hypit.core/audio-fine", symbol: "gain" }, enabled: true, parameters: { gainDb: -1 } }] }],
      groups: [{ id: "root-g1", items: ["rv", "ra"] }],
      check: ({ exec }) => ctx.enforceWebCodecsDecode("audio.nested-bus", exec),
    });

    // 2b. Sample-accurate rational audio hold (`t = 10000 + 1/3s`) & cycle loop hold (interior sample 58000, zero 64-sample block smear)
    const maxAbsRange = (samples, a, b) => { let m = 0; for (let i = a; i < b; i += 1) m = Math.max(m, Math.abs(samples[i] ?? 0)); return m; };
    await ctx.writeTimeline("timeline-audio-hold.svml", {
      id: "audio-hold", name: "audio-hold", width: 320, height: 180,
      audioTracks: [{
        kind: "audio", id: "a1", enabled: true,
        items: [audioMediaItem("ah", assets.classicAv, sec(10000), sec(1), {
          sourceTime: linearMap(1, 1, 1, 2, 1, 1),
          animations: { gain: { keyframes: [{ at: sec(0), value: 0, easing: "hold" }, { at: sec(1, 3), value: 1, easing: "hold" }] } },
        })],
      }],
    });
    const holdWav = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-audio-hold.svml", destination: "exports/audio-hold.wav",
      range: { start: sec(10000), end: sec(10001) },
      profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
    }), "audio.hold");
    const holdSamples = await decodeAudioF32Mono(holdWav.resource.address, 48000);
    assert(holdSamples.length >= 47900 && maxAbsRange(holdSamples, 0, 16000) < 1e-4 && maxAbsRange(holdSamples, 16000, 16200) > 0.1,
      `audio.hold: sample-16000 step failed (before=${maxAbsRange(holdSamples, 0, 16000)} after=${maxAbsRange(holdSamples, 16000, 16200)})`);

    await ctx.writeTimeline("timeline-audio-loop-hold.svml", {
      id: "audio-loop-hold", name: "audio-loop-hold", width: 320, height: 180,
      audioTracks: [{
        kind: "audio", id: "a1", enabled: true,
        items: [audioMediaItem("alh", assets.classicAv, sec(0), sec(2), {
          animations: { gain: { loop: "cycle", keyframes: [{ at: sec(0), value: 0, easing: "hold" }, { at: sec(5, 24), value: 1, easing: "hold" }, { at: sec(1, 2), value: 0, easing: "hold" }] } },
        })],
      }],
    });
    const loopWav = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-audio-loop-hold.svml", destination: "exports/audio-loop-hold.wav",
      profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
    }), "audio.loop-hold");
    const loopSamples = await decodeAudioF32Mono(loopWav.resource.address, 48000);
    assert(
      maxAbsRange(loopSamples, 48000, 48100) < 1e-4
      && maxAbsRange(loopSamples, 57950, 58000) < 1e-4
      && maxAbsRange(loopSamples, 58000, 58048) > 0.1,
      `audio.loop-hold: interior sample-58000 cycle hold smeared`,
    );

    // 2c. Delayed clip (t=2s..3s) `@hypit.core/audio-fine#pitch` exact 3.000s output duration
    const tmpDir = join(mediaDir, "audio-pitch");
    await mkdir(tmpDir, { recursive: true });
    const tonePath = join(tmpDir, "tone-1s.wav");
    await ffmpeg(["-f", "lavfi", "-i", "sine=f=440:r=48000:d=1.0", "-c:a", "pcm_s16le", "-ac", "2", tonePath]);
    const toneAsset = await ctx.adopt(tonePath, "audio/wav");
    await ctx.writeTimeline("timeline-audio-pitch.svml", {
      id: "audio-pitch", name: "audio-pitch", width: 320, height: 180,
      audioTracks: [{
        kind: "audio", id: "a1", enabled: true,
        items: [audioMediaItem("ap", toneAsset, sec(2), sec(1), {
          processes: [{ id: "pp", operator: { package: "@hypit.core/audio-fine", symbol: "pitch" }, enabled: true, parameters: { semitones: 3, cents: 15 } }],
        })],
      }],
    });
    const pitchWav = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-audio-pitch.svml", destination: "exports/audio-pitch.wav",
      profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
    }), "audio.pitch");
    const pitchDur = Number((await probeMedia(pitchWav.resource.address)).audio?.duration ?? 0);
    assert(Math.abs(pitchDur - 3.0) < 0.02, `audio.pitch: expected 3.000s delayed duration, got ${pitchDur.toFixed(3)}s`);

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS audio.nested-av-bus-hold-and-pitch | nestedBus(30f) + hold(@16000/@58000) + pitchDur(${pitchDur.toFixed(3)}s) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("audio.nested-av-bus-hold-and-pitch", wallMs, {
      frames: 30, fps: rNested.exec.throughputFps ?? 0,
      capture: rNested.exec.capture, encoder: `${rNested.exec.encoder}(${rNested.exec.hardwareEncoder ? "hw" : "sw"})`,
      decMode: rNested.exec.timings?.decoderMode ?? "-",
    });
  }

  // ---------------------------------------------------------------------------
  // 3. routing-and-incremental-cache: WebAudio (1x) vs server-wav (0.5x) boundary,
  //    declarative staticGain & animatedStages, audio-only edit zero picture diff
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("audio", "routing-and-incremental-cache")) {
    const t0 = performance.now();
    const tmpDir = join(mediaDir, "audio-routing");
    await mkdir(tmpDir, { recursive: true });
    const wavPath = join(tmpDir, "tone-05s.wav");
    await ffmpeg(["-f", "lavfi", "-i", "sine=f=440:r=48000:d=0.5", "-c:a", "pcm_s16le", "-ac", "2", wavPath]);
    const wavAsset = await ctx.adopt(wavPath, "audio/wav");

    // 3a. WebAudio (1x) vs server-wav (0.5x)
    for (const [doc, rateNum, rateDen, expKind] of [
      ["timeline-audio-plan-1x.svml", 1, 1, "webaudio"],
      ["timeline-audio-plan-05x.svml", 1, 2, "server-wav"],
    ]) {
      await ctx.writeTimeline(doc, {
        id: doc, name: doc, width: 320, height: 180,
        audioTracks: [{ kind: "audio", id: "a1", enabled: true, items: [audioMediaItem("ac", wavAsset, sec(0), sec(1, 2), { rateNum, rateDen })] }],
      });
      const sess = await openNleStudioProductSession({ project: host, document: doc, frameExecutor: renderRuntime.video, delivery });
      try {
        const gen = (await sess.observe({ kind: "preview" })).value.programme.generation;
        const plan = await sess.programme.audioPlan(gen, new AbortController().signal);
        assert(plan.kind === expKind, `audio.plan(${rateNum}/${rateDen}): expected ${expKind}, got ${plan.kind}`);
        if (expKind === "webaudio") assert(plan.cues.length === 1 && plan.cues[0].playbackRate === 1, `audio.plan(1x): unexpected cues`);
      } finally {
        await sess.close?.();
      }
    }

    // 3b. Declarative staticGain, animatedStages, Tier-0 guard, and audio-only incremental cache reuse
    const incProj = await ctx.writeTimeline("timeline-audio-inc.svml", {
      id: "audio-inc", name: "audio-inc", width: 320, height: 180, colorSpace: "srgb",
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [{
          id: "card", kind: "present", source: "component", component: { package: "@hypit.core/picture-elements", symbol: "shape" },
          start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
          parameters: { kind: "rectangle", fill: { color: "#e84020", opacity: 1 } },
          picture: {
            frame: { width: 320, height: 180, fit: "fill" },
            processes: [{ id: "gr", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 0 } }, animations: { "grade.exposure": { keyframes: [{ at: sec(0), value: 0 }, { at: sec(1, 2), value: 0.5 }] } } }],
          },
        }],
      }],
      audioTracks: [{
        kind: "audio", id: "a1", enabled: true,
        items: [audioMediaItem("ac", wavAsset, sec(0), sec(1, 2), {
          processes: [{ id: "ag", operator: { package: "@hypit.core/audio-fine", symbol: "gain" }, enabled: true, parameters: { gainDb: -6 } }],
        })],
      }],
    });

    const cache = new NleCompilationCache();
    const prep1 = await ctx.prepareProject(incProj, { cache });
    const pic1 = prep1.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: 320, height: 180, background: "#000000" } });
    const rgbNode = Object.values(pic1.document.compositor.nodes).find(n => n.kind === "rgb-transfer");
    assert(rgbNode?.animatedStages?.linear === true && rgbNode?.animatedStages?.correction === false,
      `audio.animatedStages: expected linear=true correction=false, got ${JSON.stringify(rgbNode?.animatedStages)}`);
    const audioProg = prep1.compileAudio();
    const expectedGain = 10 ** (-6 / 20);
    const procNode = Object.values(audioProg.nodes).find(n => n.kind === "process");
    assert(procNode !== undefined && Math.abs((procNode.program?.staticGain ?? 0) - expectedGain) < 1e-4,
      `audio.staticGain: expected ${expectedGain.toFixed(4)}, got ${JSON.stringify(procNode?.program)}`);

    // Editing ONLY gainDb (-6 -> -12) produces zero picture diff
    const editedProj = structuredClone(incProj);
    editedProj.compositions[0].audio.tracks[0].items[0].processes[0].parameters.gainDb = -12;
    const prep2 = await ctx.prepareProject(editedProj, { cache });
    const pic2 = prep2.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: 320, height: 180, background: "#000000" } });
    const toState = (p) => ({ frameCount: p.frameCount, frameRate: p.frameRate, canvas: p.canvas, document: p.document, sources: [] });
    const diff = diffPictureProgramState(toState(pic1), toState(pic2), 1, 2);
    assert(diff.document.compositor === undefined && diff.transfers.changes.length === 0,
      `audio.inc-cache: audio-only edit dirtied picture graph`);

    // WebAudio plan reflects staticGain + Tier-0 allows non-animated detail stage while blocking animated linear stage
    const sessInc = await openNleStudioProductSession({ project: host, document: "timeline-audio-inc.svml", frameExecutor: renderRuntime.video, delivery });
    try {
      const prog = (await sessInc.observe({ kind: "preview" })).value.programme;
      const plan = await sessInc.programme.audioPlan(prog.generation, new AbortController().signal);
      assert(plan.kind === "webaudio" && Math.abs(plan.cues[0].gain - expectedGain) < 1e-3,
        `audio.webaudio-staticGain: expected ${expectedGain.toFixed(4)}, got ${JSON.stringify(plan)}`);
      const st = await sessInc.programme.state(prog.generation, 0);
      sessInc.programme.installed(prog.generation, st.presentation.window);
      const insp = (await sessInc.observe({ kind: "inspector", item: "card" })).value;
      const gradeProc = insp.processes.find(p => p.id === "gr");
      assert(gradeProc !== undefined, `audio.tier0: missing grade process in inspector`);
      const detailSec = gradeProc.sections.find(s => s.fields?.some(f => f.id.includes("sharpen"))) ?? gradeProc.sections[0];
      const sharpenField = detailSec?.fields?.find(f => f.id.includes("sharpen"));
      assert(detailSec !== undefined && sharpenField !== undefined, `audio.tier0-detail: missing sharpen field in grade inspector`);
      await sessInc.draft({ kind: "begin", id: "inc-ov", expectedRevision: prog.revision });
      const allowedDr = await sessInc.draft({
        kind: "replace",
        id: "inc-ov",
        sequence: 1,
        edits: [{ kind: "inspector.edit", item: "card", section: detailSec.id, field: sharpenField.id, value: 0.45 }],
      });
      assert(allowedDr.liveOverrides?.overrides?.length === 1 && allowedDr.liveOverrides.overrides[0].kind === "rgb-transfer",
        `audio.tier0-detail: non-animated detail stage should allow Tier 0 override (got ${JSON.stringify(allowedDr.liveOverrides)})`);
      await sessInc.draft({ kind: "cancel", id: "inc-ov" });

      // Animated exposure field must NOT produce a Tier 0 override
      const updExp = structuredClone(incProj);
      updExp.compositions[0].picture.tracks[0].items[0].picture.processes[0].parameters.grade.exposure = 1.0;
      const blocked = sessInc.programme.tryLiveOverrides(updExp, updExp.compositions[0].id, [
        { kind: "inspector.edit", item: "card", section: detailSec.id, field: "grade.exposure", value: 1.0 },
      ]);
      assert(blocked === undefined, `audio.tier0-animated: animated stage edit should fall back from Tier 0`);
    } finally {
      await sessInc.close?.();
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS audio.routing-and-incremental-cache | plan(1x=webaudio,0.5x=server-wav) + staticGain + animatedStages + zeroPicDiff | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("audio.routing-and-incremental-cache", wallMs, { frames: 0 });
  }

  // ---------------------------------------------------------------------------
  // 4. bframe-smart-render-av-sync: Closed-GOP vs Open-GOP B-frame Smart Render
  //    non-origin cut [15..30) asserting exact start_time=0.000s (zero A-V drift)
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("audio", "bframe-smart-render-av-sync")) {
    const t0 = performance.now();
    const tmpDir = join(mediaDir, "audio-bframe-sync");
    await mkdir(tmpDir, { recursive: true });
    const w = 320;
    const h = 180;
    const rawPath = join(tmpDir, "bframe-bars.rgb");
    const closedMp4 = join(tmpDir, "closed-bf2.mp4");
    const openMp4 = join(tmpDir, "open-bf2.mp4");

    await writeRgbSequence(rawPath, w, h, 30, (f, x, y) => {
      const x0 = 16 + f * 9;
      return (x >= x0 && x < x0 + 10 && y >= 40 && y < 140) ? [245, 245, 245] : [20, 24, 32];
    });
    const encodeGop = (out, openGop) => ffmpeg([
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "30", "-i", rawPath,
      "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
      "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p",
      "-g", "15", "-keyint_min", "15", "-sc_threshold", "0", "-bf", "2",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-x264-params", `colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off:open-gop=${openGop ? 1 : 0}:b-adapt=0`,
      "-movflags", "+faststart", out,
    ]);
    await Promise.all([encodeGop(closedMp4, false), encodeGop(openMp4, true)]);
    const [closedAsset, openAsset] = await Promise.all([ctx.adopt(closedMp4, "video/mp4"), ctx.adopt(openMp4, "video/mp4")]);

    const runCut = async (label, assetRef) => {
      const doc = `timeline-audio-${label}.svml`;
      await ctx.writeTimeline(doc, {
        id: label, name: label, width: w, height: h,
        pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("c", assetRef, sec(0), sec(15, 30), { width: w, height: h, sourceTime: linearMap(15, 30, 15, 30) })] }],
      });
      return await ctx.awaitDelivery(await delivery.start({
        document: doc, destination: `exports/audio-${label}.mp4`,
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: true } },
      }), `audio.${label}`);
    };
    const [resClosed, resOpen] = await Promise.all([runCut("closed-bf", closedAsset), runCut("open-bf", openAsset)]);
    assert(resClosed.execution.capture === "stream-copy", `audio.closed-bf: expected stream-copy, got ${resClosed.execution.capture}`);
    assert(resOpen.execution.capture !== "stream-copy", `audio.open-bf: Open-GOP must NOT stream-copy`);

    const probeClosed = await probeMedia(resClosed.resource.address);
    const startTime = Number(probeClosed.video?.start_time ?? NaN);
    assert(Number.isFinite(startTime) && Math.abs(startTime) < 0.001,
      `audio.closed-bf: expected start_time=0.000s (setts), got ${startTime}s (B-frame A-V drift!)`);

    const expectedCx = 16 + 15 * 9 + 4.5;
    const cxClosed = brightCentroidX(await decodeFrameRgb24(resClosed.resource.address, 0), w, 50, 130, 170);
    const cxOpen = brightCentroidX(await decodeFrameRgb24(resOpen.resource.address, 0), w, 50, 130, 170);
    assert(Math.abs(cxClosed - expectedCx) <= 2.5 && Math.abs(cxOpen - expectedCx) <= 2.5,
      `audio.bframe-cut: expected frame 15 bar at cx=${expectedCx}, got closed=${cxClosed.toFixed(1)} open=${cxOpen.toFixed(1)}`);

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS audio.bframe-smart-render-av-sync | closedBf=copy(t0=${startTime.toFixed(3)}s,cx=${cxClosed.toFixed(1)}) openGop=${resOpen.execution.capture}(cx=${cxOpen.toFixed(1)}) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("audio.bframe-smart-render-av-sync", wallMs, { frames: 30, capture: "stream-copy" });
  }
}
