import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ApplicationProjectProvider, IdentifiedApplicationProject } from "../index.js";
import { createProjectManifest, HypitError } from "@hypit/project";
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
  seedNewProject?: (projectRoot: string) => Promise<void>,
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
  const manifest = createProjectManifest({ name: options.name.trim() });
  // The manifest marks a completed initialization. Leave interrupted seeding retryable.
  await seedNewProject?.(root);
  await writeNodeProjectManifest(root, manifest, "create");
  return {
    key: root,
    input: { root } satisfies NodeApplicationProjectInput,
    boundary: { root, manifest },
  };
}

async function initializeNodeApplicationDirectory(
  options: { readonly root: string; readonly name?: string },
  seedNewProject?: (projectRoot: string) => Promise<void>,
): Promise<IdentifiedApplicationProject> {
  const requested = resolve(options.root);
  const info = await stat(requested);
  if (!info.isDirectory()) throw new Error(`Directory ${requested} does not exist.`);
  const root = await realpath(requested);
  const existing = await readNodeProjectManifest(root).catch((error: unknown) => {
    if (error instanceof HypitError && error.code === "project-manifest-not-found") return undefined;
    throw error;
  });
  if (existing !== undefined) {
    return {
      key: root,
      input: { root } satisfies NodeApplicationProjectInput,
      boundary: { root, manifest: existing },
    };
  }
  await assertNodeProjectBoundaryNotNested(root);
  const projectName = options.name?.trim() || basename(root) || "Untitled Project";
  const manifest = createProjectManifest({ name: projectName });
  // The manifest marks a completed initialization. Leave interrupted seeding retryable.
  await seedNewProject?.(root);
  await writeNodeProjectManifest(root, manifest, "create");
  return {
    key: root,
    input: { root } satisfies NodeApplicationProjectInput,
    boundary: { root, manifest },
  };
}

const execFileAsync = promisify(execFile);

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function formatExecError(error: unknown, fallback: string): string {
  if (error !== null && typeof error === "object") {
    const stderr = "stderr" in error && typeof (error as { stderr?: unknown }).stderr === "string"
      ? (error as { stderr: string }).stderr.trim()
      : "";
    if (stderr.length > 0) return stderr;
  }
  return error instanceof Error ? error.message : fallback;
}

async function moveToFreedesktopTrash(canonicalRoot: string): Promise<void> {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  const trashDir = join(xdgDataHome, "Trash");
  const filesDir = join(trashDir, "files");
  const infoDir = join(trashDir, "info");
  await mkdir(filesDir, { recursive: true, mode: 0o700 });
  await mkdir(infoDir, { recursive: true, mode: 0o700 });

  const baseName = basename(canonicalRoot) || "project";
  let targetName = baseName;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const fileExists = await stat(join(filesDir, targetName)).then(() => true, () => false);
    const infoExists = await stat(join(infoDir, `${targetName}.trashinfo`)).then(() => true, () => false);
    if (!fileExists && !infoExists) break;
    targetName = `${baseName}-${suffix}`;
  }
  if (await stat(join(filesDir, targetName)).then(() => true, () => false)) {
    targetName = `${baseName}-${randomUUID().slice(0, 8)}`;
  }

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const deletionDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const encodedPath = canonicalRoot.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  const infoContent = `[Trash Info]\nPath=${encodedPath}\nDeletionDate=${deletionDate}\n`;

  const infoPath = join(infoDir, `${targetName}.trashinfo`);
  await writeFile(infoPath, infoContent, { encoding: "utf8", flag: "wx", mode: 0o600 });
  await rename(canonicalRoot, join(filesDir, targetName));
}

async function moveDirectoryToOsTrash(canonicalRoot: string): Promise<void> {
  if (process.platform === "darwin") {
    try {
      await execFileAsync("/usr/bin/trash", ["-s", canonicalRoot], { timeout: 30_000 });
      return;
    } catch (error) {
      if (!isEnoent(error)) {
        throw new Error(`Could not move project to Trash: ${formatExecError(error, "trash failed")}`);
      }
    }
    try {
      const script = [
        'ObjC.import("Foundation");',
        "function run(argv) {",
        "  const url = $.NSURL.fileURLWithPath(argv[0]);",
        "  const ok = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, $(), $());",
        '  if (!ok) throw new Error("macOS NSFileManager failed to move the project directory to Trash.");',
        "}",
      ].join("\n");
      await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, "--", canonicalRoot], { timeout: 30_000 });
      return;
    } catch (error) {
      throw new Error(`Could not move project to Trash: ${formatExecError(error, "osascript failed")}`);
    }
  }

  if (process.platform === "win32") {
    try {
      const command = [
        "Add-Type -AssemblyName Microsoft.VisualBasic;",
        "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:HYPIT_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')",
      ].join(" ");
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", command],
        {
          timeout: 30_000,
          env: { ...process.env, HYPIT_TRASH_TARGET: canonicalRoot },
        },
      );
      return;
    } catch (error) {
      throw new Error(`Could not move project to Recycle Bin: ${formatExecError(error, "PowerShell failed")}`);
    }
  }

  for (const [command, args] of [
    ["gio", ["trash", canonicalRoot]],
    ["trash-put", [canonicalRoot]],
  ] as const) {
    try {
      await execFileAsync(command, [...args], { timeout: 30_000 });
      return;
    } catch (error) {
      if (!isEnoent(error)) {
        throw new Error(`Could not move project to Trash: ${formatExecError(error, `${command} failed`)}`);
      }
    }
  }

  try {
    await moveToFreedesktopTrash(canonicalRoot);
  } catch (error) {
    throw new Error(`Could not move project to Trash: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function trashNodeApplicationProject(options: { readonly root: string }): Promise<void> {
  const requested = resolve(options.root);
  const info = await stat(requested).catch((error) => {
    if (isEnoent(error)) return undefined;
    throw error;
  });
  if (info === undefined) return;
  if (!info.isDirectory()) {
    throw new Error(`Project path ${requested} is not a directory.`);
  }
  const canonicalRoot = await realpath(requested);
  // Refuse to move any directory to Trash unless it is a valid Hypit Project Boundary.
  await readNodeProjectManifest(canonicalRoot);
  await moveDirectoryToOsTrash(canonicalRoot);
}

export type NodeApplicationProjectMediaRuntime = {
  inspectMedia: NonNullable<OpenNodeProjectHostOptions["mediaInspector"]>;
  mediaProxyDirectory(projectId: string): string | undefined;
  sourcePreviewDirectory?(projectId: string): string | undefined;
  readonly mediaProxyExecutor: NonNullable<OpenNodeProjectHostOptions["mediaProxyExecutor"]>;
  readonly mediaRemuxExecutor?: OpenNodeProjectHostOptions["mediaRemuxExecutor"];
  openMediaViewExecutor(cacheDirectory: string): ReturnType<NonNullable<OpenNodeProjectHostOptions["mediaViewExecutor"]>>;
};

export type NodeApplicationProjectProviderOptions =
  Pick<
    OpenNodeProjectHostOptions,
    "componentModuleBridge" | "watchComponents" | "watchAssets" | "documentProbes"
  >
  & {
    /** Shared host audiovisual runtime providing media probing, preview views, and proxy generation/caching. */
    readonly mediaRuntime?: NodeApplicationProjectMediaRuntime;
    /** Maps a canonical project root to its registered ApplicationProjectId for host-scoped proxy caching. */
    readonly projectIdForRoot?: (projectRoot: string) => string | undefined;
    /** Optional product-supplied hook to seed newly created projects (e.g. built-in components). */
    readonly seedNewProject?: (projectRoot: string) => Promise<void>;
  };

export function createNodeApplicationProjectProvider(
  options: NodeApplicationProjectProviderOptions = {},
): ApplicationProjectProvider {
  return {
    identify: identifyNodeApplicationProject,
    open: async (value, execution) => {
      const selected = input(value);
      const { mediaRuntime, projectIdForRoot, seedNewProject: _seed, ...shared } = options;
      const projectId = projectIdForRoot?.(selected.root);
      const proxyDirectory = projectId === undefined ? undefined : mediaRuntime?.mediaProxyDirectory(projectId);
      const viewDirectory = projectId === undefined ? undefined : mediaRuntime?.sourcePreviewDirectory?.(projectId);
      return await openNodeProjectHost({
        ...shared,
        root: selected.root,
        ...(projectId === undefined ? {} : { cacheScope: projectId }),
        ...(mediaRuntime === undefined ? {} : {
          mediaInspector: (path, mediaType, signal) => mediaRuntime.inspectMedia(path, mediaType, signal),
          mediaProxyExecutor: mediaRuntime.mediaProxyExecutor,
          ...(mediaRuntime.mediaRemuxExecutor === undefined ? {} : { mediaRemuxExecutor: mediaRuntime.mediaRemuxExecutor }),
          mediaViewExecutor: directory => mediaRuntime.openMediaViewExecutor(directory),
        }),
        ...(proxyDirectory === undefined ? {} : { mediaProxyDirectory: proxyDirectory }),
        ...(viewDirectory === undefined ? {} : { mediaViewDirectory: viewDirectory }),
        ...(execution === undefined ? {} : { execution }),
      });
    },
    createBlank: createInput => createBlankNodeApplicationProject(createInput, options.seedNewProject),
    initializeDirectory: initInput => initializeNodeApplicationDirectory(initInput, options.seedNewProject),
    trash: trashNodeApplicationProject,
  };
}
