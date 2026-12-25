import { statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ProjectMediaProxyExecutor, ProjectMediaRemuxExecutor, ProjectMediaViewExecutor } from "@hypit/media/asset/service";
import {
  openNodeProjectAssetService,
  type NodeProjectAssetService,
  type ProjectMediaInspector,
} from "@hypit/media/asset/service/node";
import {
  HypitError,
  openProjectHost,
  openProjectResourceGateway,
  projectCanvasFile,
  projectCommentsFile,
  projectTimelineFile,
  type ProjectCanonicalFiles,
  type ProjectExecutionClient,
  type ProjectExecutionDiscovery,
  type ProjectFiles,
  type ProjectHost,
} from "../index.js";
import { openNodeProjectComponentService, type NodeProjectComponentService } from "./components.js";
import { readNodeProjectManifest, writeNodeProjectManifest } from "./manifest.js";
import { createNodeProjectFiles } from "./files.js";

async function filePresent(root: string, relativePath: string): Promise<boolean> {
  const info = await stat(join(root, relativePath)).catch(() => undefined);
  return info !== undefined && info.isFile();
}

export async function observeNodeCanonicalFiles(root: string): Promise<ProjectCanonicalFiles> {
  const [timeline, canvas, comments] = await Promise.all([
    filePresent(root, projectTimelineFile),
    filePresent(root, projectCanvasFile),
    filePresent(root, projectCommentsFile),
  ]);
  return { timeline, canvas, comments };
}

export type OpenNodeProjectHostOptions = {
  readonly root: string;
  /** Host-assigned cache scope identifier (e.g. ApplicationProjectId) shared across render caches and eviction. */
  readonly cacheScope?: string;
  /** Directory this project's derived source media previews (waveforms, filmstrips, posters) are cached in, outside the Project Boundary. */
  readonly mediaViewDirectory?: string;
  readonly mediaViewExecutor?: (cacheDirectory: string) => ProjectMediaViewExecutor;
  /** Directory this project's derived preview proxies are cached in, outside the Project Boundary. */
  readonly mediaProxyDirectory?: string;
  readonly mediaProxyExecutor?: ProjectMediaProxyExecutor;
  readonly mediaRemuxExecutor?: ProjectMediaRemuxExecutor;
  /** The Media Executor step this Host binds for adoption. */
  readonly mediaInspector?: ProjectMediaInspector;
  /** Optional specifier bridge for `@hypit/sdk` & `@hypit/*` when compiling `<project>/components/`. */
  readonly componentModuleBridge?: Readonly<Record<string, string>>;
  /** Disable fs.watch for `<project>/components/` (defaults to true). */
  readonly watchComponents?: boolean;
  /** Disable fs.watch for `<project>/assets/` and `assets.json` (defaults to true). */
  readonly watchAssets?: boolean;
  readonly executionClients?: readonly ProjectExecutionClient[];
  readonly discoverExecutionClients?: ProjectExecutionDiscovery;
};

export type NodeProjectHost = ProjectHost & {
  readonly assets: NodeProjectAssetService;
  readonly components: NodeProjectComponentService;
};

export async function openNodeProjectHost(options: OpenNodeProjectHostOptions): Promise<NodeProjectHost> {
  const requested = resolve(options.root);
  let information;
  try {
    information = await stat(requested);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      throw new HypitError("not-found", "project-not-found", `Project Boundary ${requested} does not exist.`, { cause });
    }
    throw cause;
  }
  if (!information.isDirectory()) {
    throw new HypitError("invalid-request", "invalid-project-boundary", `Project Boundary ${requested} is not a directory.`);
  }
  const root = await realpath(requested);
  const manifest = await readNodeProjectManifest(root);
  const components = await openNodeProjectComponentService({
    root,
    manifest,
    ...(options.componentModuleBridge === undefined ? {} : { moduleBridge: options.componentModuleBridge }),
    ...(options.watchComponents === undefined ? {} : { watch: options.watchComponents }),
  });
  const files = createNodeProjectFiles(root);
  const viewDirectory = options.mediaViewDirectory === undefined
    ? resolve(root, ".hypit/cache/media")
    : resolve(options.mediaViewDirectory);
  const executor = options.mediaViewExecutor?.(viewDirectory);
  const proxyDirectory = options.mediaProxyDirectory === undefined ? undefined : resolve(options.mediaProxyDirectory);
  const assets = openNodeProjectAssetService({ root, files, ...(executor === undefined ? {} : { previews: executor }),
    ...(proxyDirectory === undefined || options.mediaProxyExecutor === undefined ? {} : {
      proxies: { directory: proxyDirectory, executor: options.mediaProxyExecutor },
    }),
    ...(options.mediaRemuxExecutor === undefined ? {} : { remux: options.mediaRemuxExecutor }),
    ...(options.mediaInspector === undefined ? {} : { inspect: options.mediaInspector }),
    ...(options.watchAssets === undefined ? {} : { watch: options.watchAssets }) });
  const packageFilesCache = new Map<string, ProjectFiles>();
  const resources = openProjectResourceGateway(assets, (packageName, path) => {
    const normalizedPath = path.startsWith("./") ? path.slice(2) : path;
    if (normalizedPath === "client.mjs") {
      const bundlePath = components.clientBundle?.(packageName);
      if (bundlePath !== undefined) {
        const info = statSync(bundlePath);
        if (!info.isFile()) throw new Error(`Component client bundle for ${packageName} is not a regular file.`);
        return { address: bundlePath, size: info.size };
      }
    }
    const directory = components.packageDirectory(packageName);
    if (directory === undefined) throw new Error(`Project package ${packageName} is not active.`);
    let installed = packageFilesCache.get(directory);
    if (installed === undefined) {
      installed = createNodeProjectFiles(directory);
      packageFilesCache.set(directory, installed);
    }
    const { address, size } = installed.resolve(path);
    return { address, size };
  });
  return openProjectHost({
    boundary: { root, manifest },
    ...(options.cacheScope === undefined ? {} : { cacheScope: options.cacheScope }),
    packages: components.environment,
    components,
    assets,
    files,
    resources,
    observeCanonicalFiles: () => observeNodeCanonicalFiles(root),
    persistManifest: next => writeNodeProjectManifest(root, next),
    executionClients: options.executionClients ?? [],
    ...(options.discoverExecutionClients === undefined ? {} : { discoverExecutionClients: options.discoverExecutionClients }),
  }) as NodeProjectHost;
}
