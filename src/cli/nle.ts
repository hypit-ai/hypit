import { realpath } from "node:fs/promises";
import { resolveNodeProjectBoundary } from "@hypit/project/node";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { NleStudioActionRequest, NleStudioDeliveryActionObservation, NleStudioObservation } from "@hypit/nle-studio/protocol";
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

export async function nleCommand(host: LocalHostClient, action: string, document: string, options: {
  readonly project?: string; readonly to?: string; readonly profile?: string;
  readonly renderer?: string;
  readonly noOpen?: boolean; readonly progress: boolean;
}, signal: AbortSignal): Promise<CliResult> {
  const documentPath = await realpath(resolve(options.project ?? process.cwd(), document));
  const renderer = options.renderer;
  if (renderer !== undefined && renderer !== "chromium" && renderer !== "electron") {
    throw new CliUsageError("nle export --renderer must be chromium or electron.");
  }
  const root = options.project === undefined ? await projectRoot(dirname(documentPath)) : await realpath(options.project);
  const relativeDocument = projectPath(root, documentPath);
  if (action === "open") {
    const registered = await host.registerProject(root, signal);
    const { semanticDocumentRoute } = await import("@hypit/application");
    const route = semanticDocumentRoute(registered.id, "nle", relativeDocument);
    const semanticUrl = new URL(route, host.endpoint.origin).href;
    const bootstrap = await host.bootstrapUrl(route, signal);
    if (!options.noOpen) openBrowser(bootstrap.url);
    return {
      value: { project: registered.id, document: relativeDocument, route, url: semanticUrl, bootstrapUrl: bootstrap.url },
      text: semanticUrl,
    };
  }
  const project = await host.openProject(root, signal);
  const { nleStudioProduct } = await import("@hypit/nle-studio");
  let session: { readonly handle: string; readonly project: string; readonly url: string } | undefined;
  try {
    const input = { document: relativeDocument };
    session = await host.request("/api/application/sessions", {
      method: "POST", body: { project: project.handle, product: nleStudioProduct, input, browser: false }, signal,
    });
    const routes = new URL("api/", session!.url).pathname;
    const observation = await host.request<NleStudioObservation>(routes + "observe", {
      method: "POST", body: { kind: "open" }, signal,
    });
    if (observation.kind !== "open") throw new Error("NLE Host returned an unexpected observation.");
    const { value } = observation;
    if (action === "inspect") {
      const { project, status, timeline } = value;
      return { value: { project, status, timeline }, text: `${project.document}  revision ${status.projectRevision}`
        + (status.projectDirty ? " (unsaved)" : "") + `\n${timeline.scene.tracks.length} tracks · ${timeline.scene.programmeEndFrame} frames` };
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
        ? `${progress.attempt === "retry" ? "Retrying with Electron frame capture" : "Rendering picture"} ${progress.completedFrames}/${progress.totalFrames} frames`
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
