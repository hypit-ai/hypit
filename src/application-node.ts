import { createHash, randomUUID } from "node:crypto";
import { rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createApplicationJobTracker,
  openApplicationHost,
  type ApplicationAccountController,
  type ApplicationByokStore,
  type ApplicationCapabilities,
  type ApplicationExecutionDirectory,
  type ApplicationHost,
  type ApplicationJobTracker,
  type ApplicationProductProvider,
  type ApplicationStateStore,
} from "@hypit/application";
import {
  createNodeApplicationProjectProvider,
  openNodeApplicationByokStore,
  openNodeApplicationServer,
  openNodeApplicationStateStore,
  openNodeApplicationLibrary,
  type BundledLibraryPackage,
  type NodeApplicationExecutionAdapter,
  type NodeApplicationLibraryService,
  type NodeApplicationProductAdapter,
  type NodeApplicationServer,
} from "@hypit/application/node";
import { createStudioAppNodeAdapter } from "@hypit/studio/node";
import { ensureNodeCanvas } from "@hypit/canvas/node";
import { createCanvasStudioProductProvider } from "@hypit/canvas/session";
import { canvasStudioNodeProductAdapter } from "@hypit/canvas/session/node";
import { createNleProject, serializeNleProject } from "@hypit/nle";
import { projectCanvasFile, projectTimelineFile, type ProjectHost } from "@hypit/project";
import {
  createNleStudioProductProvider,
} from "@hypit/nle/session";
import { nleStudioNodeProductAdapter } from "@hypit/nle/session/node";
import { prepareNodeProjectFile } from "@hypit/project/node";
import {
  openLocalRenderRuntime,
  type LocalRenderRuntime,
} from "@hypit/render-local";
import { type LocalHtmlVideoTools } from "@hypit/render-local/video";

import { canvasProjectAdapter } from "./canvas-project.js";
import { nodeHypitCacheRoot, nodeHypitDataRoot, nodeHypitDefaultProjectsDir } from "./node-data-root.js";
import { hypitRelease } from "./release.js";
import { assertProjectMediaUnused } from "./project-media.js";

export * from "@hypit/application/node";
export {
  findNodeHypitApplicationEndpoint,
  nodeHypitApplicationEndpointPath,
  publishNodeHypitApplicationEndpoint,
  type NodeHypitApplicationEndpoint,
  type NodeHypitApplicationEndpointLease,
  type NodeHypitApplicationEndpointOptions,
} from "./application-endpoint.js";

export type OpenNodeHypitApplicationOptions = {
  readonly dataRoot?: string;
  readonly cacheRoot?: string;
  readonly capabilities?: ApplicationCapabilities;
  readonly state?: ApplicationStateStore;
  readonly account?: ApplicationAccountController;
  readonly byok?: ApplicationByokStore;
  readonly library?: NodeApplicationLibraryService;
  readonly jobs?: ApplicationJobTracker;
  readonly execution?: ApplicationExecutionDirectory;
  readonly closeExecution?: boolean;
  /** Local audiovisual tools supplied to the default NLE Studio executors. */
  readonly localHtmlVideo?: LocalHtmlVideoTools;
  /** Optional shared host-scoped local render runtime. */
  readonly renderRuntime?: LocalRenderRuntime;
  readonly products?: readonly ApplicationProductProvider[];
};

export type OpenNodeHypitApplicationServerOptions = OpenNodeHypitApplicationOptions & {
  readonly application?: ApplicationHost;
  readonly productAdapters?: readonly NodeApplicationProductAdapter[];
  readonly executionAdapter?: NodeApplicationExecutionAdapter;
  readonly hostname?: string;
  readonly port?: number;
  readonly allowPortFallback?: boolean;
  readonly socketPath?: string;
  readonly idleTimeoutMs?: number;
  readonly onShutdownRequested?: (reason: "handover" | "stop" | "idle") => void;
  readonly token?: string;
  readonly requireAuth?: boolean;
};

function slugifyId(name: string, fallback: string): string {
  const stem = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 48);
  return stem.length > 0 ? stem : fallback;
}

async function ensureCanonicalTimeline(project: ProjectHost): Promise<void> {
  const fullPath = join(project.boundary.root, projectTimelineFile);
  const existing = await stat(fullPath).catch(() => undefined);
  if (existing !== undefined) return;
  const target = await prepareNodeProjectFile(project.boundary.root, projectTimelineFile, {
    label: "Timeline document",
    createDirectories: true,
  });
  const title = project.boundary.manifest.name;
  const nleProject = createNleProject({
    id: slugifyId(title, "timeline"),
    name: title,
    canvas: { width: 1920, height: 1080 },
  });
  const svml = serializeNleProject(nleProject);
  const temp = join(dirname(target.address), `.${randomUUID()}.svml.tmp`);
  try {
    await writeFile(temp, svml, "utf8");
    const present = await stat(target.address).catch(() => undefined);
    if (present === undefined) await rename(temp, target.address);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

async function ensureCanonicalDocument(project: ProjectHost, product: string, document: string): Promise<void> {
  if (product === "hypit.nle-studio" && document === projectTimelineFile) {
    await ensureCanonicalTimeline(project);
    return;
  }
  if (product === "hypit.canvas-studio" && document === projectCanvasFile) {
    await ensureNodeCanvas(project, projectCanvasFile, project.boundary.manifest.name);
  }
}

function bundledLibraryPackages(): readonly BundledLibraryPackage[] {
  const resolveDir = (specifier: string) => dirname(dirname(fileURLToPath(import.meta.resolve(specifier))));
  return [
    { package: "@hypit/text-fine", directory: resolveDir("@hypit/text-fine/hypit") },
    { package: "@hypit/picture-elements", directory: resolveDir("@hypit/picture-elements/hypit") },
    { package: "@hypit/color-fine", directory: resolveDir("@hypit/color-fine/hypit") },
    { package: "@hypit/motion-fine", directory: resolveDir("@hypit/motion-fine/hypit") },
    { package: "@hypit/audio-fine", directory: resolveDir("@hypit/audio-fine/hypit") },
  ];
}

export function openNodeHypitApplication(
  options: OpenNodeHypitApplicationOptions = {},
): ApplicationHost {
  const dataRoot = options.dataRoot ?? nodeHypitDataRoot();
  const cacheRoot = options.cacheRoot ?? nodeHypitCacheRoot();
  const state = options.state ?? openNodeApplicationStateStore({
    dataRoot,
    defaultProjectsDir: nodeHypitDefaultProjectsDir(),
  });
  const byok = options.byok ?? openNodeApplicationByokStore({ dataRoot });
  const jobs = options.jobs ?? createApplicationJobTracker();
  const bundledPackages = bundledLibraryPackages();
  const ownsLibrary = options.library === undefined;
  const library = options.library ?? openNodeApplicationLibrary({
    dataRoot,
    bundledPackages,
    engineVersion: hypitRelease,
    jobs,
    catalogUrl: () => state.settings().registryUrl,
  });
  const ownsRenderRuntime = options.renderRuntime === undefined;
  const renderRuntime = options.renderRuntime ?? openLocalRenderRuntime({
    ...(options.localHtmlVideo ?? {}),
    cacheRoot,
  });
  const trackedMediaRuntime = {
    inspectMedia: renderRuntime.inspectMedia.bind(renderRuntime),
    mediaProxyDirectory: renderRuntime.mediaProxyDirectory.bind(renderRuntime),
    sourcePreviewDirectory: renderRuntime.sourcePreviewDirectory.bind(renderRuntime),
    openMediaViewExecutor: renderRuntime.openMediaViewExecutor.bind(renderRuntime),
    mediaRemuxExecutor: renderRuntime.mediaRemuxExecutor,
    mediaProxyExecutor: {
      generate: (generation: Parameters<typeof renderRuntime.generateMediaProxy>[0]) => {
        const controller = new AbortController();
        const upstream = generation.signal;
        const signal = upstream === undefined ? controller.signal : AbortSignal.any([upstream, controller.signal]);
        const label = generation.address.split(/[\\/]/u).at(-1) ?? "media";
        return jobs.track({
          kind: "proxy",
          title: `Generating preview proxy (${label})`,
          cancel: () => controller.abort(new Error("Preview proxy generation cancelled.")),
        }, () => renderRuntime.generateMediaProxy({ ...generation, signal }, signal));
      },
      close: () => renderRuntime.mediaProxyExecutor.close(),
    },
  };
  const projectCacheScope = (project: { readonly boundary: { readonly root: string } }): string =>
    state.projectByRoot(project.boundary.root)?.id
      ?? createHash("sha256").update(project.boundary.root).digest("hex").slice(0, 16);
  return openApplicationHost({
    state,
    byok,
    library,
    closeLibrary: ownsLibrary,
    runtime: renderRuntime,
    closeRuntime: ownsRenderRuntime,
    jobs,
    ...(options.account === undefined ? {} : { account: options.account }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    ensureDocument: ensureCanonicalDocument,
    projects: createNodeApplicationProjectProvider({
      mediaRuntime: trackedMediaRuntime,
      projectIdForRoot: root => state.projectByRoot(root)?.id,
    }),
    products: [createNleStudioProductProvider({
      deliveryExecutor: renderRuntime.video,
      frameExecutor: renderRuntime.video,
      ...(renderRuntime.segmentStore === undefined ? {} : {
        segmentStore: renderRuntime.segmentStore,
        segmentScope: projectCacheScope,
      }),
      ...(renderRuntime.picturePreviewCacheRoot === undefined ? {} : {
        picturePreviewCacheDir: project => renderRuntime.picturePreviewDirectory(projectCacheScope(project)),
        onPicturePreviewWrite: () => renderRuntime.notifyPicturePreviewWrite(),
      }),
      initialPreviewTier: () => {
        const quality = state.settings().previewQuality;
        return quality === "auto" ? "full" : quality;
      },
      assertMediaUnused: assertProjectMediaUnused,
      ...(options.localHtmlVideo === undefined ? {} : { mediaTools: options.localHtmlVideo }),
    }), createCanvasStudioProductProvider({
      assertMediaUnused: assertProjectMediaUnused,
    }), ...(options.products ?? [])],
    ...(options.execution === undefined ? {} : { execution: options.execution }),
    ...(options.closeExecution === undefined ? {} : { closeExecution: options.closeExecution }),
  });
}

export function openNodeHypitApplicationServer(
  options: OpenNodeHypitApplicationServerOptions = {},
): NodeApplicationServer {
  const dataRoot = options.dataRoot ?? nodeHypitDataRoot();
  const state = options.state ?? openNodeApplicationStateStore({
    dataRoot,
    defaultProjectsDir: nodeHypitDefaultProjectsDir(),
  });
  const application = options.application ?? openNodeHypitApplication({ ...options, dataRoot, state });
  const home = createStudioAppNodeAdapter({
    libraryOrigins: () => [state.settings().registryUrl, process.env.HYPIT_LIBRARY_CATALOG_URL],
    theme: () => state.settings().theme,
  });
  return openNodeApplicationServer({
    application,
    closeApplication: options.application === undefined,
    home,
    projectAdapters: [canvasProjectAdapter()],
    release: hypitRelease,
    products: [nleStudioNodeProductAdapter, canvasStudioNodeProductAdapter, ...(options.productAdapters ?? [])],
    ...(options.executionAdapter === undefined ? {} : { executionAdapter: options.executionAdapter }),
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.allowPortFallback === undefined ? {} : { allowPortFallback: options.allowPortFallback }),
    ...(options.socketPath === undefined ? {} : { socketPath: options.socketPath }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.onShutdownRequested === undefined ? {} : { onShutdownRequested: options.onShutdownRequested }),
    ...(options.token === undefined ? {} : { token: options.token }),
    ...(options.requireAuth === undefined ? {} : { requireAuth: options.requireAuth }),
  });
}
