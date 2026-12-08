import { mkdir, realpath, writeFile } from "node:fs/promises";
import { resolveNodeProjectBoundary } from "@hypit/project/node";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { NleStudioActionRequest, NleStudioDeliveryActionObservation, NleStudioObservation } from "@hypit/nle/session/protocol";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, readJsonInput, type CliResult } from "./io.js";
import { openBrowser } from "./terminal.js";

export const projectRoot = resolveNodeProjectBoundary;

function projectPath(root: string, path: string) {
  const child = relative(root, resolve(root, path));
  if (child === "" || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new CliUsageError("Choose a file inside the selected Project Boundary.");
  }
  return child.split(sep).join("/");
}

function parseAtSpec(
  raw: string,
  editRate: { readonly numerator: number; readonly denominator: number },
): number[] {
  const tokens = raw.split(",").map(item => item.trim()).filter(Boolean);
  if (tokens.length === 0) throw new CliUsageError("nle frame --at requires at least one time (seconds) or frame (f:<index>).");
  const frames: number[] = [];
  for (const token of tokens) {
    if (/^f:/iu.test(token)) {
      const value = Number(token.slice(2));
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new CliUsageError(`Invalid frame specification ${token}. Use a non-negative integer like f:24.`);
      }
      frames.push(value);
      continue;
    }
    const seconds = Number(token);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new CliUsageError(`Invalid time specification ${token}. Use non-negative seconds like 1.5 or frame index like f:36.`);
    }
    frames.push(Math.max(0, Math.round((seconds * editRate.numerator) / editRate.denominator)));
  }
  return [...new Set(frames)].sort((a, b) => a - b);
}

export async function nleCommand(host: LocalHostClient, action: string, document: string | undefined, options: {
  readonly project?: string;
  readonly to?: string;
  readonly profile?: string;
  readonly renderer?: string;
  readonly composition?: string;
  readonly at?: string;
  readonly width?: string;
  readonly height?: string;
  readonly background?: string;
  readonly noOpen?: boolean;
  readonly progress: boolean;
}, signal: AbortSignal): Promise<CliResult> {
  const renderer = options.renderer;
  if (renderer !== undefined && renderer !== "chromium") {
    throw new CliUsageError("nle export --renderer must be chromium.");
  }
  const explicitRoot = options.project === undefined ? undefined : await projectRoot(await realpath(resolve(options.project)));
  let root: string;
  let documentPath: string;
  if (document === undefined) {
    root = explicitRoot ?? await projectRoot(process.cwd());
    documentPath = await realpath(resolve(root, "timeline.svml"));
  } else {
    documentPath = await realpath(resolve(explicitRoot ?? process.cwd(), document));
    root = explicitRoot ?? await projectRoot(dirname(documentPath));
  }
  const relativeDocument = projectPath(root, documentPath);

  if (action === "open") {
    const registered = await host.registerProject(root, signal);
    const route = `/projects/${encodeURIComponent(registered.id)}/timeline`;
    const semanticUrl = new URL(route, host.endpoint.origin).href;
    if (!options.noOpen) openBrowser(semanticUrl);
    return {
      value: { project: registered.id, document: relativeDocument, route, url: semanticUrl },
      text: semanticUrl,
    };
  }

  const project = await host.openProject(root, signal);
  const { nleStudioProduct } = await import("@hypit/nle/session");
  let session: { readonly handle: string; readonly project: string; readonly url: string } | undefined;
  try {
    const input = { document: relativeDocument };
    session = await host.request("/api/application/sessions", {
      method: "POST", body: { project: project.handle, product: nleStudioProduct, input, browser: false }, signal,
    });
    const routes = new URL("api/", session!.url).pathname;

    if (action === "validate") {
      const result = await host.request<{
        readonly ok: boolean;
        readonly document: string;
        readonly revision: number;
        readonly dirty: boolean;
        readonly composition: string;
        readonly canvas: { readonly width: number; readonly height: number };
        readonly editRate: { readonly numerator: number; readonly denominator: number };
        readonly tracks: number;
        readonly items: number;
        readonly transitions: number;
        readonly durationSeconds: number;
        readonly totalFrames: number;
        readonly diagnostics: readonly { readonly owner: string; readonly message: string; readonly path?: string }[];
      }>(routes + "validate", {
        method: "POST",
        body: options.composition === undefined ? {} : { composition: options.composition },
        signal,
      });
      const fps = Number((result.editRate.numerator / result.editRate.denominator).toFixed(3));
      const summary = `${result.ok ? "VALID" : "INVALID"} ${result.document} (${result.composition})`
        + ` · ${result.canvas.width}x${result.canvas.height} @ ${fps}fps`
        + ` · ${result.tracks} tracks · ${result.items} items · ${result.transitions} transitions`
        + ` · ${result.durationSeconds.toFixed(2)}s (${result.totalFrames} frames)`;
      const diagLines = result.diagnostics.map(d => `ERROR [${d.owner}]${d.path ? ` (${d.path})` : ""}: ${d.message}`);
      return {
        value: result,
        text: [summary, ...diagLines].join("\n"),
        failed: !result.ok,
      };
    }

    const observation = await host.request<NleStudioObservation>(routes + "observe", {
      method: "POST", body: { kind: "open" }, signal,
    });
    if (observation.kind !== "open") throw new Error("NLE Host returned an unexpected observation.");
    const { value } = observation;

    if (action === "inspect") {
      const { project: proj, status, timeline } = value;
      return {
        value: { project: proj, status, timeline },
        text: `${proj.document}  revision ${status.projectRevision}`
          + (status.projectDirty ? " (unsaved)" : "")
          + `\n${timeline.scene.tracks.length} tracks · ${timeline.scene.programmeEndFrame} frames`,
      };
    }

    if (action === "frame") {
      if (options.at === undefined) throw new CliUsageError("nle frame requires --at <seconds|f:frame,...>.");
      if (options.to === undefined) throw new CliUsageError("nle frame requires --to <output.png|directory>.");
      const frames = parseAtSpec(options.at, value.timeline.scene.editRate);
      const width = options.width === undefined ? undefined : Number(options.width);
      const height = options.height === undefined ? undefined : Number(options.height);
      if (width !== undefined && (!Number.isSafeInteger(width) || width < 2)) throw new CliUsageError("nle frame --width must be an integer >= 2.");
      if (height !== undefined && (!Number.isSafeInteger(height) || height < 2)) throw new CliUsageError("nle frame --height must be an integer >= 2.");
      const rendered = await host.request<{
        readonly document: string;
        readonly revision: number;
        readonly composition: string;
        readonly width: number;
        readonly height: number;
        readonly editRate: { readonly numerator: number; readonly denominator: number };
        readonly frames: readonly {
          readonly frame: number;
          readonly seconds: number;
          readonly bytes: number;
          readonly pngBase64: string;
        }[];
      }>(routes + "frames", {
        method: "POST",
        body: {
          frames,
          ...(options.composition === undefined ? {} : { composition: options.composition }),
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height }),
          ...(options.background === undefined ? {} : { background: options.background }),
        },
        signal,
      });
      const destination = resolve(options.to);
      const singlePngFile = rendered.frames.length === 1 && destination.toLowerCase().endsWith(".png");
      await mkdir(singlePngFile ? dirname(destination) : destination, { recursive: true });
      const written: Array<{ readonly frame: number; readonly seconds: number; readonly path: string; readonly width: number; readonly height: number; readonly bytes: number }> = [];
      for (const item of rendered.frames) {
        const outPath = singlePngFile
          ? destination
          : join(destination, `frame-${String(item.frame).padStart(6, "0")}.png`);
        await writeFile(outPath, Buffer.from(item.pngBase64, "base64"));
        written.push({
          frame: item.frame,
          seconds: Number(item.seconds.toFixed(4)),
          path: outPath,
          width: rendered.width,
          height: rendered.height,
          bytes: item.bytes,
        });
      }
      return {
        value: {
          document: rendered.document,
          composition: rendered.composition,
          revision: rendered.revision,
          width: rendered.width,
          height: rendered.height,
          frames: written,
        },
        text: written.map(item =>
          `frame ${item.frame} (${item.seconds.toFixed(2)}s) -> ${item.path}  (${item.width}x${item.height} · ${item.bytes} bytes)`).join("\n"),
      };
    }

    if (options.to === undefined) throw new CliUsageError("nle export requires --to.");
    const { width, height } = value.canvas.canvas;
    const profile = options.profile === undefined ? {
      picture: { width, height, frameRate: value.timeline.scene.editRate, background: "#000000", quality: "standard" as const },
      audio: { channels: 2 as const, sampleRate: 48_000 },
    } : await readJsonInput(options.profile) as Extract<NleStudioActionRequest, { kind: "delivery" }>["profile"];
    const destination = projectPath(root, options.to);
    const request: NleStudioActionRequest = { kind: "delivery", destination, profile, expectedProjectRevision: value.status.projectRevision,
      ...(renderer === undefined ? {} : { renderer }) };
    let delivery = await host.request<NleStudioDeliveryActionObservation>(routes + "actions", { method: "POST", body: request, signal });
    let previous: string | undefined;
    const actionPath = routes + `actions/${encodeURIComponent(delivery.handle)}`;
    while (delivery.state === "queued" || delivery.state === "running") {
      const progress = delivery.state === "running" ? delivery.progress : undefined;
      const line = progress?.phase === "visual"
        ? `Rendering picture ${progress.completedFrames}/${progress.totalFrames} frames`
        : progress?.phase === "audio" ? "Processing audio" : progress?.phase === "mux" ? "Muxing MP4" : "Preparing export";
      if (options.progress && line !== previous) process.stderr.write(`${line}\n`);
      previous = line;
      await delay(300, undefined, { signal });
      delivery = await host.request<NleStudioDeliveryActionObservation>(actionPath, { signal });
    }
    if (delivery.state === "failed") throw new Error(delivery.diagnostic);
    if (delivery.state !== "complete") throw new Error("NLE export was cancelled.");
    const { execution, mediaType } = delivery.result;
    return {
      value: { destination, revision: value.status.projectRevision, unsaved: value.status.projectDirty,
        execution, mediaType },
      text: `Exported ${destination} from revision ${value.status.projectRevision}${value.status.projectDirty ? " (unsaved)" : ""}.`
        + `\n${execution.renderer} · ${execution.encoder}`
        + ("fallbackReason" in execution ? ` (${execution.fallbackReason})` : ""),
    };
  } finally {
    try {
      if (session !== undefined) await host.request(`/api/application/sessions/${encodeURIComponent(session.handle)}`, { method: "DELETE" });
    } finally {
      await host.closeProject(project.handle);
    }
  }
}
