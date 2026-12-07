import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ProjectMediaProxyExecutor, ProjectMediaViewExecutor } from "@hypit/media/asset/service";
import {
  openNodeProjectAssetService,
  type NodeProjectAssetService,
  type ProjectMediaInspector,
} from "@hypit/media/asset/service/node";
import {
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
import { readNodeProjectManifest } from "./manifest.js";
import type { BundledNodeHypitPackage, NodeProjectPackageLocator } from "./packages.js";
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
  readonly mediaViewExecutor?: (cacheDirectory: string) => ProjectMediaViewExecutor;
  /** Directory this project's derived preview proxies are cached in, outside the Project Boundary. */
  readonly mediaProxyDirectory?: string;
  readonly mediaProxyExecutor?: ProjectMediaProxyExecutor;
  /** Directory this project's derived L2 picture preview cache lives in, outside the Project Boundary. */
  readonly pictureCacheDirectory?: string;
  /** The Media Executor step this Host binds for adoption. */
  readonly mediaInspector?: ProjectMediaInspector;
  readonly bundledPackages?: readonly BundledNodeHypitPackage[];
  /** Optional external package locator (e.g. Global Library cache `<data-root>/library/components`). */
  readonly packageLocator?: NodeProjectPackageLocator;
  /** Optional specifier bridge for `@hypit/sdk` & `@hypit/*` when compiling `<project>/components/`. */
  readonly componentModuleBridge?: Readonly<Record<string, string>>;
  /** Disable fs.watch for `<project>/components/` (defaults to true). */
  readonly watchComponents?: boolean;
  readonly executionClients?: readonly ProjectExecutionClient[];
  readonly discoverExecutionClients?: ProjectExecutionDiscovery;
};

export type NodeProjectHost = ProjectHost & {
  readonly assets: NodeProjectAssetService;
  readonly components: NodeProjectComponentService;
};

export async function openNodeProjectHost(options: OpenNodeProjectHostOptions): Promise<NodeProjectHost> {
  const requested = resolve(options.root);
  const information = await stat(requested);
  if (!information.isDirectory()) throw new Error(`Project Boundary ${requested} is not a directory.`);
  const root = await realpath(requested);
  const manifest = await readNodeProjectManifest(root);
  const bundled = options.bundledPackages ?? [];
  const components = await openNodeProjectComponentService({
    root,
    manifest,
    bundled,
    ...(options.packageLocator === undefined ? {} : { packageLocator: options.packageLocator }),
    ...(options.componentModuleBridge === undefined ? {} : { moduleBridge: options.componentModuleBridge }),
    ...(options.watchComponents === undefined ? {} : { watch: options.watchComponents }),
  });
  const files = createNodeProjectFiles(root);
  const executor = options.mediaViewExecutor?.(resolve(root, ".hypit/cache/media"));
  const proxyDirectory = options.mediaProxyDirectory === undefined ? undefined : resolve(options.mediaProxyDirectory);
  const assets = openNodeProjectAssetService({ root, files, ...(executor === undefined ? {} : { previews: executor }),
    ...(proxyDirectory === undefined || options.mediaProxyExecutor === undefined ? {} : {
      proxies: { directory: proxyDirectory, executor: options.mediaProxyExecutor },
    }),
    ...(options.mediaInspector === undefined ? {} : { inspect: options.mediaInspector }) });
  const packageFilesCache = new Map<string, ProjectFiles>();
  const resources = openProjectResourceGateway(assets, (packageName, path) => {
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
  const pictureCacheDirectory = options.pictureCacheDirectory === undefined ? undefined : resolve(options.pictureCacheDirectory);
  return openProjectHost({
    boundary: { root, manifest },
    packages: components.environment,
    components,
    assets,
    files,
    resources,
    ...(pictureCacheDirectory === undefined ? {} : { pictureCacheDirectory }),
    observeCanonicalFiles: () => observeNodeCanonicalFiles(root),
    executionClients: options.executionClients ?? [],
    ...(options.discoverExecutionClients === undefined ? {} : { discoverExecutionClients: options.discoverExecutionClients }),
  }) as NodeProjectHost;
}
