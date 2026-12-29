import { randomUUID } from "node:crypto";
import { rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createApplicationJobTracker,
  openApplicationHost,
  parsePackPackageName,
  type ApplicationAccountController,
  type ApplicationCapabilitiesInput,
  type ApplicationExecutionService,
  type ApplicationHost,
  type ApplicationJobTracker,
  type ApplicationProductProvider,
  type ApplicationStateStore,
} from "@hypit/application";
import type { HypiHubCredentialSource } from "@hypit/hypihub";
import {
  createNodeApplicationProjectProvider,
  openNodeApplicationPacks,
  openNodeApplicationServer,
  openNodeApplicationStateStore,
  type BundledPackSpec,
  type ExternalPackComponentReference,
  type NodeApplicationExecutionAdapter,
  type NodeApplicationPacksService,
  type NodeApplicationProductAdapter,
  type NodeApplicationRenderStageAdapter,
  type NodeApplicationRenderWorkerAdapter,
  type NodeApplicationServer,
} from "@hypit/application/node";
import { createStudioAppNodeAdapter } from "@hypit/studio/node";
import { ensureNodeCanvas, openNodeCanvas, type NodeCanvas } from "@hypit/canvas/node";
import { createCanvasStudioProductProvider } from "@hypit/canvas/session";
import { canvasStudioNodeProductAdapter } from "@hypit/canvas/session/node";
import { collectNleProjectPackageSymbols, createNleProject, readNleProject, serializeNleProject } from "@hypit/nle";
import { projectRenderCacheScope } from "@hypit/nle/delivery";
import {
  projectCanvasFile,
  projectCommentsFile,
  projectTimelineFile,
  type ProjectDocumentProbe,
  type ProjectHost,
  type ProjectHostContext,
} from "@hypit/project";
import {
  createNleStudioProductProvider,
} from "@hypit/nle/session";
import {
  createNleShelfCatalog,
  extractNleAdoptedPackageDependencies,
  inspectNleProjectComponents,
  nleStudioNodeProductAdapter,
} from "@hypit/nle/session/node";
import type { NleShelfCatalog } from "@hypit/nle/session/protocol";
import { prepareNodeProjectFile } from "@hypit/project/node";
import {
  openLocalRenderRuntime,
  type LocalRenderRuntime,
  type PictureWorkerBackend,
} from "@hypit/render-local";
import { type LocalPictureVideoTools } from "@hypit/render-local/video";

import { createNodePackContentGrantResolver } from "./content-grant-node.js";
import { nodeHypitCacheRoot, nodeHypitDataRoot, nodeHypitDefaultProjectsDir } from "./node-data-root.js";
import { hypitRelease } from "./release.js";
import { assertProjectMediaUnused, rewriteProjectAssetPaths } from "./project-media.js";
import { createProjectCoverCoordinator } from "./project-cover.js";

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
  readonly capabilities?: ApplicationCapabilitiesInput;
  readonly state?: ApplicationStateStore;
  readonly account?: ApplicationAccountController;
  readonly credential?: HypiHubCredentialSource;
  readonly packs?: NodeApplicationPacksService;
  readonly shelf?: NleShelfCatalog;
  readonly jobs?: ApplicationJobTracker;
  readonly execution?: ApplicationExecutionService;
  readonly closeExecution?: boolean;
  /** Local audiovisual tools supplied to the default NLE Studio executors. */
  readonly localPictureVideo?: LocalPictureVideoTools;
  /** Optional custom loopback PictureWorkerBackend (e.g. Electron WebContents) replacing headless Chrome fallback. */
  readonly localPictureBackend?: PictureWorkerBackend;
  /** Disable local headless Chromium fallback (cloud/headless host mode). */
  readonly disableLocalBrowser?: boolean;
  /** Optional shared host-scoped local render runtime. */
  readonly renderRuntime?: LocalRenderRuntime;
  readonly products?: readonly ApplicationProductProvider[];
};

export type OpenNodeHypitApplicationServerOptions = OpenNodeHypitApplicationOptions & {
  readonly application?: ApplicationHost;
  readonly productAdapters?: readonly NodeApplicationProductAdapter[];
  readonly executionAdapter?: NodeApplicationExecutionAdapter;
  readonly renderStageAdapter?: NodeApplicationRenderStageAdapter;
  readonly renderWorkerAdapter?: NodeApplicationRenderWorkerAdapter;
  readonly hostname?: string;
  readonly port?: number;
  readonly allowPortFallback?: boolean;
  readonly socketPath?: string;
  readonly idleTimeoutMs?: number;
  readonly onShutdownRequested?: (reason: "handover" | "stop" | "idle") => void;
  readonly token?: string;
  readonly requireAuth?: boolean;
  readonly trustedProxy?: boolean;
  readonly frameAncestors?: string;
};

function createStatelessDocumentProbe(owner: string, path: string): ProjectDocumentProbe<ProjectHostContext> {
  return {
    owner,
    path,
    async observeState(context, documentPath) {
      const fullPath = join(context.boundary.root, documentPath);
      const info = await stat(fullPath).catch(() => undefined);
      if (info === undefined || !info.isFile()) return { exists: false };
      let revision: string | undefined;
      try {
        revision = context.files.resolve(documentPath).version;
      } catch {
        // Ignore resolution errors for symlinks outside the Project Boundary.
      }
      return {
        exists: true,
        ...(revision === undefined ? {} : { revision }),
        savedAt: info.mtime.toISOString(),
      };
    },
  };
}

const canonicalProjectDocumentProbes: readonly ProjectDocumentProbe<ProjectHostContext>[] = [
  createStatelessDocumentProbe("nle.project", projectTimelineFile),
  createStatelessDocumentProbe("canvas.document", projectCanvasFile),
  createStatelessDocumentProbe("hypit.feedback", projectCommentsFile),
];

function slugifyId(name: string, fallback: string): string {
  const stem = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  if (stem.length === 0) return fallback;
  const prefixed = /^[a-z]/u.test(stem) ? stem : `${fallback}_${stem}`;
  return prefixed.slice(0, 48);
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

function bundledHypitPacks(): readonly BundledPackSpec[] {
  const resolveDir = (specifier: string) => dirname(dirname(fileURLToPath(import.meta.resolve(specifier))));
  return [
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.text",
        title: { en: "Hypit Text", "zh-CN": "Hypit 文本", "zh-TW": "Hypit 文字", ja: "Hypit テキスト", ko: "Hypit 텍스트" },
        description: { en: "Built-in typography and caption components." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "text-fine", directory: resolveDir("@hypit/text-fine/hypit") }],
    },
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.elements",
        title: { en: "Hypit Elements", "zh-CN": "Hypit 图形元素", "zh-TW": "Hypit 圖形元素", ja: "Hypit エレメント", ko: "Hypit 요소" },
        description: { en: "Built-in vector shapes and brand elements." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "picture-elements", directory: resolveDir("@hypit/picture-elements/hypit") }],
    },
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.color",
        title: { en: "Hypit Color", "zh-CN": "Hypit 调色", "zh-TW": "Hypit 調色", ja: "Hypit カラー", ko: "Hypit 컬러" },
        description: { en: "Built-in color grading, optical bloom, and film halation." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "color-fine", directory: resolveDir("@hypit/color-fine/hypit") }],
    },
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.motion",
        title: { en: "Hypit Motion", "zh-CN": "Hypit 动效与转场", "zh-TW": "Hypit 動效與轉場", ja: "Hypit モーション", ko: "Hypit 모션" },
        description: { en: "Built-in animations, visual effects, masks, and transitions." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "motion-fine", directory: resolveDir("@hypit/motion-fine/hypit") }],
    },
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.audio",
        title: { en: "Hypit Audio", "zh-CN": "Hypit 音频处理", "zh-TW": "Hypit 音訊處理", ja: "Hypit オーディオ", ko: "Hypit 오디오" },
        description: { en: "Built-in audio mixing and signal processing operators." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "audio-fine", directory: resolveDir("@hypit/audio-fine/hypit") }],
    },
  ];
}

function collectExternalPackComponents(input: {
  readonly svmlText?: string;
  readonly canvasText?: string;
}): readonly ExternalPackComponentReference[] {
  const refs = new Map<string, ExternalPackComponentReference>();
  if (input.svmlText !== undefined) {
    const project = readNleProject(input.svmlText);
    for (const symbol of collectNleProjectPackageSymbols(project)) {
      const parsed = parsePackPackageName(symbol.package);
      if (parsed !== undefined) {
        refs.set(`${parsed.packId}/${parsed.slug}`, parsed);
      }
    }
  }
  if (input.canvasText !== undefined) {
    try {
      const parsedCanvas = JSON.parse(input.canvasText) as unknown;
      const visit = (value: unknown) => {
        if (value === null || typeof value !== "object") return;
        if (Array.isArray(value)) {
          value.forEach(visit);
          return;
        }
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          if (key === "package" && typeof entry === "string") {
            const parsed = parsePackPackageName(entry);
            if (parsed !== undefined) {
              refs.set(`${parsed.packId}/${parsed.slug}`, parsed);
            }
          } else {
            visit(entry);
          }
        }
      };
      visit(parsedCanvas);
    } catch {
      // Canvas validation belongs to @hypit/canvas.
    }
  }
  return [...refs.values()];
}

const applicationRenderStageAdapters = new WeakMap<ApplicationHost, NodeApplicationRenderStageAdapter>();
const applicationRenderWorkerAdapters = new WeakMap<ApplicationHost, NodeApplicationRenderWorkerAdapter>();

export function openNodeHypitApplication(
  options: OpenNodeHypitApplicationOptions = {},
): ApplicationHost {
  const dataRoot = options.dataRoot ?? nodeHypitDataRoot();
  const cacheRoot = options.cacheRoot ?? nodeHypitCacheRoot();
  const state = options.state ?? openNodeApplicationStateStore({
    dataRoot,
    defaultProjectsDir: nodeHypitDefaultProjectsDir(),
  });
  const jobs = options.jobs ?? createApplicationJobTracker();
  const bundledPacks = bundledHypitPacks();
  const ownsPacks = options.packs === undefined;
  const packs = options.packs ?? openNodeApplicationPacks({
    dataRoot,
    cacheRoot,
    bundledPacks,
    engineVersion: hypitRelease,
    jobs,
    resolveGrant: createNodePackContentGrantResolver(
      options.credential === undefined ? {} : { credential: options.credential },
    ),
    inspectAdoptedPackage: extractNleAdoptedPackageDependencies,
    collectExternalPackComponents,
  });
  const ownsShelf = options.shelf === undefined;
  const shelf = options.shelf ?? createNleShelfCatalog({
    dataRoot,
    cacheRoot,
    packs,
  });
  const ownsRenderRuntime = options.renderRuntime === undefined;
  const renderRuntime = options.renderRuntime ?? openLocalRenderRuntime({
    ...(options.localPictureVideo ?? {}),
    ...(options.localPictureBackend === undefined ? {} : { localBackend: options.localPictureBackend }),
    ...(options.disableLocalBrowser === undefined ? {} : { disableLocalBrowser: options.disableLocalBrowser }),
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
  const prerenderListeners = new Set<(enabled: boolean) => void>();
  const previewQualityListeners = new Set<(quality: "auto" | "full" | "half" | "quarter") => void>();
  let hostRef: ApplicationHost | undefined;
  const covers = createProjectCoverCoordinator({
    getHost: () => {
      if (hostRef === undefined) throw new Error("ApplicationHost is not initialized yet.");
      return hostRef;
    },
    renderRuntime,
  });
  const host = openApplicationHost({
    state,
    covers,
    packs,
    closePacks: ownsPacks,
    runtime: renderRuntime,
    closeRuntime: ownsRenderRuntime,
    jobs,
    ...(options.account === undefined ? {} : { account: options.account }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    ensureDocument: ensureCanonicalDocument,
    projects: createNodeApplicationProjectProvider({
      mediaRuntime: trackedMediaRuntime,
      projectIdForRoot: root => state.projectByRoot(root)?.id,
      documentProbes: canonicalProjectDocumentProbes,
    }),
    products: [createNleStudioProductProvider({
      deliveryExecutor: renderRuntime.video,
      frameExecutor: renderRuntime.video,
      trackDelivery: async ({ projectRoot, handle, destination, service }) => {
        await host.runProjectBackgroundTask(
          projectRoot,
          {
            id: `export:${handle}`,
            kind: "export",
            title: `Exporting ${destination}`,
            cancel: () => {
              service.cancel(handle);
            },
          },
          async (_project, signal, job) => {
            await new Promise<void>((resolveDone) => {
              const onAbort = () => {
                service.cancel(handle);
              };
              if (signal.aborted) {
                service.cancel(handle);
                resolveDone();
                return;
              }
              signal.addEventListener("abort", onAbort, { once: true });
              const unsubscribe = service.subscribe(handle, (observation) => {
                if (observation.state === "running") {
                  const p = observation.progress;
                  if (p.phase === "visual" && p.totalFrames > 0) {
                    job.update({ progress: p.completedFrames / p.totalFrames });
                  } else if (p.phase === "audio" && p.totalStems !== undefined && p.totalStems > 0) {
                    job.update({ progress: (p.completedStems ?? 0) / p.totalStems });
                  } else if (p.phase === "mux") {
                    job.update({ progress: 0.98 });
                  }
                  return;
                }
                if (observation.state === "queued") return;
                signal.removeEventListener("abort", onAbort);
                unsubscribe();
                resolveDone();
              });
            });
          },
        );
      },
      ...(renderRuntime.segmentStore === undefined ? {} : {
        segmentStore: renderRuntime.segmentStore,
      }),
      ...(renderRuntime.audioMixdownStore === undefined ? {} : {
        audioMixdownStore: renderRuntime.audioMixdownStore,
      }),
      prerender: {
        enabled: () => state.settings().prerender,
        previewQuality: () => state.settings().previewQuality,
        subscribe: (listener) => {
          prerenderListeners.add(listener);
          return () => { prerenderListeners.delete(listener); };
        },
        subscribePreviewQuality: (listener) => {
          previewQualityListeners.add(listener);
          return () => { previewQualityListeners.delete(listener); };
        },
      },
      ...(renderRuntime.picturePreviewCacheRoot === undefined ? {} : {
        picturePreviewCacheDir: project => renderRuntime.picturePreviewDirectory(projectRenderCacheScope(project)),
        onPicturePreviewWrite: () => renderRuntime.notifyPicturePreviewWrite(),
      }),
      initialPreviewTier: () => {
        const quality = state.settings().previewQuality;
        return quality === "half" || quality === "quarter" ? quality : "full";
      },
      ...(renderRuntime.tools.preferredBackend === undefined ? {} : {
        preferredBackend: renderRuntime.tools.preferredBackend,
      }),
      removeAssets: true,
      shelf,
      closeShelf: ownsShelf,
      allowedDependencyPackIds: packs.bundledPackIds,
      ...(options.localPictureVideo === undefined ? {} : { mediaTools: options.localPictureVideo }),
    }), createCanvasStudioProductProvider({
      subscribeCatalogChanged: listener => host.subscribe(event => {
        if (event.kind === "execution.changed") listener();
      }),
      trackSettlement: async ({ projectRoot, document, node, invocation }) => {
        let activeCanvas: NodeCanvas | undefined;
        await host.runProjectBackgroundTask(
          projectRoot,
          {
            id: `canvas-settle:${invocation}`,
            kind: "invocation",
            title: `Canvas materialization (${node})`,
            cancel: async () => {
              await activeCanvas?.cancel({ node, invocation }).catch(() => undefined);
            },
          },
          async (project, signal) => {
            const canvas = await openNodeCanvas(project, document);
            activeCanvas = canvas;
            try {
              await canvas.settled(node, invocation, signal);
            } finally {
              activeCanvas = undefined;
              canvas.close();
            }
          },
        );
      },
    }), ...(options.products ?? [])],
    ...(options.execution === undefined ? {} : { execution: options.execution }),
    ...(options.closeExecution === undefined ? {} : { closeExecution: options.closeExecution }),
  });
  hostRef = host;
  let lastPrerender = state.settings().prerender;
  let lastPreviewQuality = state.settings().previewQuality;
  host.subscribe((event) => {
    if (event.kind === "packs.changed" && event.catalogUpdated === true) {
      shelf.checkNow?.();
      return;
    }
    if (event.kind !== "settings.changed") return;
    const settings = host.settings();
    const nextPrerender = settings.prerender;
    if (nextPrerender !== lastPrerender) {
      lastPrerender = nextPrerender;
      for (const listener of [...prerenderListeners]) {
        try { listener(nextPrerender); } catch { /* Ignore listener errors. */ }
      }
    }
    const nextQuality = settings.previewQuality;
    if (nextQuality !== lastPreviewQuality) {
      lastPreviewQuality = nextQuality;
      for (const listener of [...previewQualityListeners]) {
        try { listener(nextQuality); } catch { /* Ignore listener errors. */ }
      }
    }
  });
  applicationRenderStageAdapters.set(host, renderRuntime.stageRegistry);
  applicationRenderWorkerAdapters.set(host, renderRuntime.remoteBridge);
  return host;
}

export function openNodeHypitApplicationServer(
  options: OpenNodeHypitApplicationServerOptions = {},
): NodeApplicationServer {
  const application = options.application ?? openNodeHypitApplication(options);
  const renderStageAdapter = options.renderStageAdapter
    ?? options.renderRuntime?.stageRegistry
    ?? applicationRenderStageAdapters.get(application);
  const renderWorkerAdapter = options.renderWorkerAdapter
    ?? options.renderRuntime?.remoteBridge
    ?? applicationRenderWorkerAdapters.get(application);
  const home = createStudioAppNodeAdapter({
    packOrigins: () => [process.env.HYPIT_PACKS_CATALOG_URL, process.env.HYPIT_SHELF_CATALOG_URL],
    // Hypit Desktop owns the theme of its Studio tabs through `prefers-color-scheme`.
    theme: () => {
      const { managedHost, deployment } = application.capabilities();
      return managedHost && deployment === "local" ? undefined : application.settings().theme;
    },
    ...(options.frameAncestors === undefined ? {} : { frameAncestors: options.frameAncestors }),
  });
  return openNodeApplicationServer({
    application,
    closeApplication: options.application === undefined,
    home,
    assertMediaUnused: assertProjectMediaUnused,
    rewriteAssetPaths: rewriteProjectAssetPaths,
    componentInspector: input => inspectNleProjectComponents(
      input,
      application.packs?.bundledPackIds === undefined
        ? {}
        : { allowedDependencyPackIds: application.packs.bundledPackIds },
    ),
    release: hypitRelease,
    products: [nleStudioNodeProductAdapter, canvasStudioNodeProductAdapter, ...(options.productAdapters ?? [])],
    ...(options.executionAdapter === undefined ? {} : { executionAdapter: options.executionAdapter }),
    ...(renderStageAdapter === undefined ? {} : { renderStageAdapter }),
    ...(renderWorkerAdapter === undefined ? {} : { renderWorkerAdapter }),
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.allowPortFallback === undefined ? {} : { allowPortFallback: options.allowPortFallback }),
    ...(options.socketPath === undefined ? {} : { socketPath: options.socketPath }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.onShutdownRequested === undefined ? {} : { onShutdownRequested: options.onShutdownRequested }),
    ...(options.token === undefined ? {} : { token: options.token }),
    ...(options.requireAuth === undefined ? {} : { requireAuth: options.requireAuth }),
    ...(options.trustedProxy === undefined ? {} : { trustedProxy: options.trustedProxy }),
  });
}
