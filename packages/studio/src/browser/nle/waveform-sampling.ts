import { mediaPreviewSampleRate, waveformPeaksPerBlock } from "@hypit/media";

export function buildWaveformSelection(duration: number, from: number, to: number, samplesPerPeak: number) {
  const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
  const first = Math.max(0, Math.floor(Math.min(from, to) * mediaPreviewSampleRate / blockSamples) - 1);
  const last = Math.min(
    Math.ceil(Math.round(duration * mediaPreviewSampleRate) / blockSamples),
    Math.ceil(Math.max(from, to) * mediaPreviewSampleRate / blockSamples) + 1,
  );
  if (last <= first) return undefined;
  return {
    preset: "waveform" as const,
    samplesPerPeak,
    blocks: Array.from({ length: last - first }, (_, i) => first + i),
  };
}

// X is in sample columns, Y in units of peak amplitude relative to the baseline.
export function drawWaveform(ctx: CanvasRenderingContext2D, amplitudes: Float32Array, centered: boolean,
  previous?: Float32Array, mix = 1) {
  const columns = amplitudes.length;
  const peak = (x: number) => previous && mix < 1
    ? previous[x]! * (1 - mix) + amplitudes[x]! * mix : amplitudes[x]!;
  ctx.beginPath();
  ctx.moveTo(0, -peak(0));
  for (let x = 0; x < columns; x++) ctx.lineTo(x + .5, -peak(x));
  ctx.lineTo(columns, -peak(columns - 1));
  if (centered) {
    ctx.lineTo(columns, peak(columns - 1));
    for (let x = columns - 1; x >= 0; x--) ctx.lineTo(x + .5, peak(x));
    ctx.lineTo(0, peak(0));
  } else {
    ctx.lineTo(columns, 0);
    ctx.lineTo(0, 0);
  }
  ctx.closePath();
  ctx.fill();
}

const refinementDuration = 100;

export type WaveformPaint = {
  resolution: number;
  samples: Float32Array;
  transition?: { from: Float32Array; start: number };
};

export function refineWaveform(previous: WaveformPaint | undefined, resolution: number, samples: Float32Array, now: number): WaveformPaint {
  if (!previous || previous.samples.length !== samples.length) return { resolution, samples };
  const transition = previous.resolution === resolution ? previous.transition : { from: previous.samples, start: now };
  return transition && now - transition.start < refinementDuration ? { resolution, samples, transition } : { resolution, samples };
}

export function paintRefinement(ctx: CanvasRenderingContext2D, paint: WaveformPaint, centered: boolean, now: number) {
  const { samples, transition } = paint;
  const mix = transition ? Math.min(1, Math.max(0, (now - transition.start) / refinementDuration)) : 1;
  drawWaveform(ctx, samples, centered, transition?.from, mix);
  return mix < 1;
}
