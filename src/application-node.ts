import { randomUUID } from "node:crypto";
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  openApplicationHost,
  type ApplicationExecutionDirectory,
  type ApplicationHost,
  type ApplicationProductProvider,
  type ApplicationStateStore,
} from "@hypit/application";
import {
  createNodeApplicationProjectProvider,
  loadOrCreateNodeBrowserSessionKey,
  openNodeApplicationServer,
  openNodeApplicationStateStore,
  type NodeApplicationDocumentCreator,
  type NodeApplicationExecutionAdapter,
  type NodeApplicationProductAdapter,
  type NodeApplicationServer,
} from "@hypit/application/node";
import { applicationHomeNodeAdapter } from "@hypit/application-home/node";
import { readCanvas } from "@hypit/canvas";
import { createNodeCanvas } from "@hypit/canvas/node";
import { createCanvasStudioProductProvider } from "@hypit/canvas-studio";
import { canvasStudioNodeProductAdapter } from "@hypit/canvas-studio/node";
import { createNleProject, readNleProject, serializeNleProject } from "@hypit/nle";
import type { ProjectDocumentKind } from "@hypit/project";
import {
  createNleStudioProductProvider,
} from "@hypit/nle-studio";
import { nleStudioNodeProductAdapter } from "@hypit/nle-studio/node";
import { prepareNodeProjectFile } from "@hypit/project/node";
import {
  createLocalHtmlVideoExecutor,
  type LocalHtmlVideoTools,
} from "@hypit/html-video-local";

import { canvasProjectAdapter } from "./canvas-project.js";
import { nodeHypitDataRoot, nodeHypitDefaultProjectsDir } from "./node-data-root.js";
import { hypitRelease } from "./release.js";
import { assertProjectMediaUnused } from "./project-media.js";
import { LocalMediaSourcePreviews, generateLocalMediaProxy, inspectMediaFileForAdoption, renderLocalMediaView } from "@hypit/media-local";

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
  readonly state?: ApplicationStateStore;
  readonly execution?: ApplicationExecutionDirectory;
  readonly closeExecution?: boolean;
  /** Local audiovisual tools supplied to the default NLE Studio executors. */
  readonly localHtmlVideo?: LocalHtmlVideoTools;
  readonly products?: readonly ApplicationProductProvider[];
};

export type OpenNodeHypitApplicationServerOptions = OpenNodeHypitApplicationOptions & {
  readonly application?: ApplicationHost;
  readonly productAdapters?: readonly NodeApplicationProductAdapter[];
  readonly executionAdapter?: NodeApplicationExecutionAdapter;
  readonly documentCreators?: Readonly<Record<string, NodeApplicationDocumentCreator>>;
  readonly hostname?: string;
  readonly port?: number;
  readonly allowPortFallback?: boolean;
  readonly socketPath?: string;
  readonly idleTimeoutMs?: number;
  readonly onShutdownRequested?: (reason: "handover" | "stop" | "idle") => void;
  readonly token?: string;
  readonly cookieSecret?: string;
};

function slugifyFileStem(name: string, fallback: string): string {
  const stem = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return stem.length > 0 ? stem : fallback;
}

async function uniqueProjectPath(root: string, directory: string, stem: string, suffix: string): Promise<string> {
  for (let index = 0; index < 10_000; index += 1) {
    const candidate = `${directory}/${index === 0 ? stem : `${stem}-${index + 1}`}${suffix}`;
    const info = await stat(join(root, candidate)).catch(() => undefined);
    if (info === undefined) return candidate;
  }
  return `${directory}/${stem}-${randomUUID().slice(0, 6)}${suffix}`;
}

/** Owner documents listed in each Project's document index. */
const documentKinds: readonly ProjectDocumentKind[] = [
  {
    owner: "nle.project",
    suffix: ".svml",
    title: async (address) => readNleProject(await readFile(address, "utf8")).name,
  },
  {
    owner: "canvas.document",
    suffix: ".canvas.json",
    title: async (address) => readCanvas(JSON.parse(await readFile(address, "utf8"))).name,
  },
];

/** Product route segment that opens each indexed owner document. */
const documentRoutes: Readonly<Record<string, string>> = {
  "nle.project": "nle",
  "canvas.document": "canvas",
};

const defaultDocumentCreators: Readonly<Record<string, NodeApplicationDocumentCreator>> = {
  async nle(project, input) {
    const title = input.name.trim();
    if (title.length === 0) throw new Error("Timeline name must be non-empty.");
    const stem = slugifyFileStem(title, "timeline");
    const relativePath = input.path?.trim()
      || await uniqueProjectPath(project.boundary.root, "edits", stem, ".svml");
    if (!relativePath.toLowerCase().endsWith(".svml")) {
      throw new Error("NLE document path must end with .svml.");
    }
    const existing = await stat(join(project.boundary.root, relativePath)).catch(() => undefined);
    if (existing !== undefined) throw new Error(`Timeline ${relativePath} already exists.`);
    const target = await prepareNodeProjectFile(project.boundary.root, relativePath, {
      label: "NLE document",
      createDirectories: true,
    });
    const documentId = slugifyFileStem(title, "edit").replace(/-/gu, "_");
    const nleProject = createNleProject({
      id: documentId,
      name: title,
      canvas: { width: 1920, height: 1080 },
    });
    const svml = serializeNleProject(nleProject);
    const temp = join(dirname(target.address), `.${randomUUID()}.svml.tmp`);
    try {
      await writeFile(temp, svml, "utf8");
      await rename(temp, target.address);
    } finally {
      await unlink(temp).catch(() => undefined);
    }
    return { path: target.path, title };
  },
  async canvas(project, input) {
    const title = input.name.trim();
    if (title.length === 0) throw new Error("Canvas name must be non-empty.");
    const stem = slugifyFileStem(title, "canvas");
    const relativePath = input.path?.trim()
      || await uniqueProjectPath(project.boundary.root, "generation", stem, ".canvas.json");
    if (!relativePath.toLowerCase().endsWith(".canvas.json")) {
      throw new Error("Canvas document path must end with .canvas.json.");
    }
    await createNodeCanvas(project, relativePath, title);
    return { path: relativePath, title };
  },
};

export function openNodeHypitApplication(
  options: OpenNodeHypitApplicationOptions = {},
): ApplicationHost {
  const dataRoot = options.dataRoot ?? nodeHypitDataRoot();
  const state = options.state ?? openNodeApplicationStateStore({
    dataRoot,
    defaultProjectsDir: nodeHypitDefaultProjectsDir(),
  });
  const video = createLocalHtmlVideoExecutor(options.localHtmlVideo ?? {});
  return openApplicationHost({
    state,
    projects: createNodeApplicationProjectProvider({ documentKinds,
      mediaInspector: (path, mediaType, signal) => inspectMediaFileForAdoption(path, mediaType, {
        ...(options.localHtmlVideo?.ffprobePath === undefined ? {} : { ffprobePath: options.localHtmlVideo.ffprobePath }),
        ...(signal === undefined ? {} : { signal }),
      }),
      mediaProxyDirectory: root => {
        const id = state.projectByRoot(root)?.id;
        return id === undefined ? undefined : join(dataRoot, "media-proxies", id);
      },
      mediaProxyExecutor: {
        generate: generation => generateLocalMediaProxy(generation, options.localHtmlVideo),
        close: async () => {},
      },
      mediaViewExecutor: directory => {
      const source = new LocalMediaSourcePreviews(directory, options.localHtmlVideo);
      return {
        render: (media, request, signal) => renderLocalMediaView({ media, request, tools: source.tools, signal }),
        sourcePreview: (media, request, signal) => source.read(media, request, signal),
        close: () => source.close(),
      };
    } }),
    products: [createNleStudioProductProvider({
      deliveryExecutor: video,
      frameExecutor: video,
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
  const application = options.application ?? openNodeHypitApplication({ ...options, dataRoot });
  const cookieSecret = options.cookieSecret ?? loadOrCreateNodeBrowserSessionKey(dataRoot);
  return openNodeApplicationServer({
    application,
    closeApplication: options.application === undefined,
    home: applicationHomeNodeAdapter,
    projectAdapters: [canvasProjectAdapter()],
    documentCreators: { ...defaultDocumentCreators, ...(options.documentCreators ?? {}) },
    documentRoutes,
    release: hypitRelease,
    products: [nleStudioNodeProductAdapter, canvasStudioNodeProductAdapter, ...(options.productAdapters ?? [])],
    ...(options.executionAdapter === undefined ? {} : { executionAdapter: options.executionAdapter }),
    cookieSecret,
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.allowPortFallback === undefined ? {} : { allowPortFallback: options.allowPortFallback }),
    ...(options.socketPath === undefined ? {} : { socketPath: options.socketPath }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.onShutdownRequested === undefined ? {} : { onShutdownRequested: options.onShutdownRequested }),
    ...(options.token === undefined ? {} : { token: options.token }),
  });
}
