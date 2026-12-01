import { realpath, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectMediaViewExecutor } from "@hypit/media-asset/service";
import {
  openNodeProjectMediaService,
  type NodeProjectMediaService,
} from "@hypit/media-asset/service/node";
import {
  openProjectHost,
  openProjectResourceGateway,
  type ProjectExecutionClient,
  type ProjectExecutionDiscovery,
  type ProjectHost,
} from "../index.js";
import { readNodeProjectManifest } from "./manifest.js";
import { loadNodeProjectPackageEnvironment } from "./packages.js";
import { createNodeProjectFiles } from "./files.js";

async function requireFile(path: string, label: string): Promise<void> {
  const information = await stat(path).catch(() => undefined);
  if (information?.isFile() !== true) throw new Error(`${label} is missing at ${path}.`);
}

export type OpenNodeProjectHostOptions = {
  readonly root: string;
  readonly mediaViewExecutor?: (cacheDirectory: string) => ProjectMediaViewExecutor;
  readonly executionClients?: readonly ProjectExecutionClient[];
  readonly discoverExecutionClients?: ProjectExecutionDiscovery;
};

export type NodeProjectHost = ProjectHost & {
  readonly media: NodeProjectMediaService;
};

export async function openNodeProjectHost(options: OpenNodeProjectHostOptions): Promise<NodeProjectHost> {
  const requested = resolve(options.root);
  const information = await stat(requested);
  if (!information.isDirectory()) throw new Error(`Project Boundary ${requested} is not a directory.`);
  const root = await realpath(requested);
  await requireFile(resolve(root, "package.json"), "Project package manifest");
  await requireFile(resolve(root, "pnpm-lock.yaml"), "Project package lockfile");
  const manifest = await readNodeProjectManifest(root);
  const packages = await loadNodeProjectPackageEnvironment(root, manifest);
  const files = createNodeProjectFiles(root);
  const executor = options.mediaViewExecutor?.(resolve(root, ".hypit/cache/media"));
  const media = openNodeProjectMediaService({ root, files, ...(executor === undefined ? {} : { previews: executor }) });
  const packageFiles = new Map(packages.packages().map(name =>
    [name, createNodeProjectFiles(realpathSync(resolve(root, "node_modules", name)))] as const));
  const resources = openProjectResourceGateway(media, (packageName, path) => {
    const installed = packageFiles.get(packageName);
    if (installed === undefined) throw new Error(`Project package ${packageName} is not active.`);
    const { address, size } = installed.resolve(path);
    return { address, size };
  });
  return openProjectHost({
    boundary: { root, manifest },
    packages,
    media,
    files,
    resources,
    executionClients: options.executionClients ?? [],
    ...(options.discoverExecutionClients === undefined ? {} : { discoverExecutionClients: options.discoverExecutionClients }),
  }) as NodeProjectHost;
}
