import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { ApplicationProjectProvider, IdentifiedApplicationProject } from "../index.js";
import { createProjectManifest } from "@hypit/project";
import {
  assertNodeProjectBoundaryNotNested,
  openNodeProjectHost,
  readNodeProjectManifest,
  resolveNodeProjectBoundary,
  writeNodeProjectManifest,
  type OpenNodeProjectHostOptions,
} from "@hypit/project/node";

type NodeApplicationProjectInput = {
  readonly root: string;
};

function input(value: unknown): NodeApplicationProjectInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || typeof (value as { root?: unknown }).root !== "string") {
    throw new Error("Node Application Project input requires a root path.");
  }
  return { root: (value as { root: string }).root };
}

async function identifyNodeApplicationProject(value: unknown): Promise<IdentifiedApplicationProject> {
  const selected = input(value);
  const root = await resolveNodeProjectBoundary(selected.root);
  const manifest = await readNodeProjectManifest(root);
  return {
    key: root,
    input: { root } satisfies NodeApplicationProjectInput,
    boundary: { root, manifest },
  };
}

async function createBlankNodeApplicationProject(
  options: { readonly root: string; readonly name: string },
): Promise<IdentifiedApplicationProject> {
  const target = resolve(options.root);
  await assertNodeProjectBoundaryNotNested(target);
  const existing = await stat(target).catch(() => undefined);
  if (existing !== undefined) {
    if (!existing.isDirectory()) throw new Error(`Destination ${target} already exists and is not a directory.`);
    const entries = await readdir(target);
    if (entries.length > 0) throw new Error(`Destination ${target} already exists and is not empty.`);
  }
  await mkdir(target, { recursive: true });
  const root = await realpath(target);
  const manifest = createProjectManifest({ name: options.name.trim(), standardLibrary: "default", packages: [] });
  await writeNodeProjectManifest(root, manifest);
  return {
    key: root,
    input: { root } satisfies NodeApplicationProjectInput,
    boundary: { root, manifest },
  };
}

async function initializeNodeApplicationDirectory(
  options: { readonly root: string; readonly name?: string },
): Promise<IdentifiedApplicationProject> {
  const requested = resolve(options.root);
  const info = await stat(requested);
  if (!info.isDirectory()) throw new Error(`Directory ${requested} does not exist.`);
  const root = await realpath(requested);
  const existing = await readNodeProjectManifest(root).catch(() => undefined);
  if (existing !== undefined) {
    return {
      key: root,
      input: { root } satisfies NodeApplicationProjectInput,
      boundary: { root, manifest: existing },
    };
  }
  await assertNodeProjectBoundaryNotNested(root);
  const projectName = options.name?.trim() || basename(root) || "Untitled Project";
  const manifest = createProjectManifest({ name: projectName, standardLibrary: "default", packages: [] });
  await writeNodeProjectManifest(root, manifest);
  return {
    key: root,
    input: { root } satisfies NodeApplicationProjectInput,
    boundary: { root, manifest },
  };
}

export type NodeApplicationProjectProviderOptions =
  Pick<
    OpenNodeProjectHostOptions,
    "mediaViewExecutor" | "mediaProxyExecutor" | "mediaInspector" | "bundledPackages" | "packageLocator" | "componentModuleBridge" | "watchComponents"
  >
  & {
    /** One cache directory per canonical project root, outside the Project Boundary. Unregistered projects skip the cache. */
    readonly mediaProxyDirectory?: (projectRoot: string) => string | undefined;
    /** One L2 picture preview cache directory per canonical project root, outside the Project Boundary. */
    readonly pictureCacheDirectory?: (projectRoot: string) => string | undefined;
  };

export function createNodeApplicationProjectProvider(
  options: NodeApplicationProjectProviderOptions = {},
): ApplicationProjectProvider {
  return {
    identify: identifyNodeApplicationProject,
    open: async (value, executionClients, discoverExecutionClients) => {
      const selected = input(value);
      const { mediaProxyDirectory: proxyDirFor, pictureCacheDirectory: pictureDirFor, ...shared } = options;
      const proxyDirectory = proxyDirFor?.(selected.root);
      const pictureDirectory = pictureDirFor?.(selected.root);
      return await openNodeProjectHost({
        ...shared,
        root: selected.root,
        ...(proxyDirectory === undefined ? {} : { mediaProxyDirectory: proxyDirectory }),
        ...(pictureDirectory === undefined ? {} : { pictureCacheDirectory: pictureDirectory }),
        executionClients,
        ...(discoverExecutionClients === undefined ? {} : { discoverExecutionClients }),
      });
    },
    createBlank: createBlankNodeApplicationProject,
    initializeDirectory: initializeNodeApplicationDirectory,
  };
}
