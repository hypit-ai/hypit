import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { rootNleComposition, type NleProject } from "@hypit/nle";
import { planNleCoverFrame, type NleDeliveryActionObservation, type NleDeliveryService } from "@hypit/nle/delivery";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import { HypitError, type ProjectHost } from "@hypit/project";
import { runBoundedMediaProcess, type LocalMediaToolchain } from "@hypit/render-local/media";
import { listingMediaRules } from "./documents.js";
import { packTimelineFile } from "./files.js";

/** What people see of a Pack before they use it, as files in the listing of the Pack. */
export type PackShowcase = {
  readonly cover: { readonly aspect: string; readonly poster: string; readonly preview: string };
  readonly videos: readonly [{ readonly id: string; readonly src: string; readonly poster: string; readonly aspect: string }];
};

const files = { video: "video.mp4", poster: "cover.jpg", preview: "cover-preview.mp4" } as const;
const previewSeconds = 6;
/** Longest side of the pictures that the list and the details page show. */
const posterPixels = 1280;
const previewPixels = 720;

function aspectOf({ width, height }: { readonly width: number; readonly height: number }): string {
  const divisor = (a: number, b: number): number => (b === 0 ? a : divisor(b, a % b));
  const common = divisor(width, height);
  return `${width / common}:${height / common}`;
}

function progressOf(observation: NleDeliveryActionObservation): number {
  if (observation.state !== "running") return 0;
  const { progress } = observation;
  if (progress.phase === "visual") return progress.totalFrames > 0 ? 0.9 * progress.completedFrames / progress.totalFrames : 0;
  return progress.phase === "prepare" ? 0 : 0.9;
}

/** Exports the timeline the way `nle export` does, with the settings that prerendered segments have. */
async function exportTimeline(input: {
  readonly timeline: NleProject;
  readonly delivery: NleDeliveryService;
  /** Path in the project. */
  readonly destination: string;
  readonly signal: AbortSignal;
  readonly onProgress: (fraction: number) => void;
}): Promise<void> {
  const { timeline, delivery, destination, signal, onProgress } = input;
  const { width, height } = rootNleComposition(timeline).picture.canvas;
  signal.throwIfAborted();
  const handle = await delivery.start({
    document: packTimelineFile,
    destination,
    snapshot: timeline,
    profile: {
      picture: {
        width, height, frameRate: timeline.editRate, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard", alpha: "opaque",
      },
      audio: { channels: 2, sampleRate: 48_000 },
    },
  });
  const cancel = () => { delivery.cancel(handle); };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  let unsubscribe: (() => void) | undefined;
  try {
    const last = await new Promise<NleDeliveryActionObservation>(done => {
      unsubscribe = delivery.subscribe(handle, observation => {
        if (observation.state === "queued" || observation.state === "running") onProgress(progressOf(observation));
        else done(observation);
      });
    });
    signal.throwIfAborted();
    if (last.state === "failed") throw new HypitError("internal", "export-failed", last.diagnostic);
    if (last.state !== "complete") throw new HypitError("rejected", "export-cancelled", "The export of the timeline was cancelled.");
  } finally {
    unsubscribe?.();
    signal.removeEventListener("abort", cancel);
  }
}

/** Exports the finished video of a project into `directory` and takes the cover from it. */
export async function renderShowcase(input: {
  readonly project: ProjectHost;
  readonly timeline: NleProject;
  readonly delivery: NleDeliveryService;
  readonly directory: string;
  readonly tools: LocalMediaToolchain;
  readonly signal: AbortSignal;
  readonly onProgress: (fraction: number) => void;
}): Promise<PackShowcase> {
  const { project, timeline, delivery, directory, tools, signal, onProgress } = input;
  const local = `.hypit/cache/pack-showcase-${randomUUID()}.mp4`;
  const exported = join(project.boundary.root, local);
  const target = (name: string) => join(directory, name);
  const encode = (source: string, seek: readonly string[], output: readonly string[], destination: string) => runBoundedMediaProcess({
    executable: tools.ffmpegPath,
    argv: ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...seek, "-i", source, ...output, destination],
    timeoutMs: 30 * 60_000,
    maxStdoutBytes: 1024 * 1024,
    signal,
  });
  const fit = (pixels: number) => `scale=w='if(gte(iw,ih),min(${pixels},iw),-2)':h='if(gte(iw,ih),-2,min(${pixels},ih))'`;
  const h264 = (bitsPerSecond: number) => [
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-b:v", String(bitsPerSecond), "-maxrate", String(bitsPerSecond), "-bufsize", String(bitsPerSecond * 2), "-movflags", "+faststart",
  ];

  try {
    await exportTimeline({ timeline, delivery, destination: local, signal, onProgress });
    await mkdir(directory, { recursive: true });

    const plan = planNleCoverFrame(timeline);
    const seconds = (frames: number) => frames * timeline.editRate.denominator / timeline.editRate.numerator;
    const duration = seconds(plan?.totalFrames ?? 0);
    const shownAt = seconds(plan?.primaryFrame ?? 0);
    const startAt = Math.max(0, Math.min(shownAt, duration - previewSeconds));
    await encode(exported, ["-ss", String(shownAt)], ["-frames:v", "1", "-vf", fit(posterPixels), "-q:v", "3", "-update", "1"], target(files.poster));
    await encode(exported, ["-ss", String(startAt), "-t", String(previewSeconds)], ["-an", "-vf", fit(previewPixels), ...h264(2_000_000)], target(files.preview));

    const { maxBytes } = listingMediaRules.video;
    if ((await stat(exported)).size > maxBytes && duration > 0) {
      // A long timeline is encoded once more, to the size that a Pack may show.
      const audio = 192_000;
      await encode(exported, [], ["-c:a", "aac", "-b:a", String(audio), ...h264(Math.floor(maxBytes * 8 * 0.94 / duration) - audio)], target(files.video));
    } else {
      await copyFile(exported, target(files.video));
    }
    onProgress(1);
  } finally {
    await rm(exported, { force: true });
  }

  const aspect = aspectOf(rootNleComposition(timeline).picture.canvas);
  const path = (name: string) => `listing/${name}`;
  return {
    cover: { aspect, poster: path(files.poster), preview: path(files.preview) },
    videos: [{ id: "main", src: path(files.video), poster: path(files.poster), aspect }],
  };
}
