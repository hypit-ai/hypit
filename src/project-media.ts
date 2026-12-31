import { randomUUID } from "node:crypto";
import { readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { canvasNodeMediaInputs, decodeCanvas, encodeCanvas, rewriteCanvasAssetPaths, type CanvasDocument, type CanvasNode } from "@hypit/canvas";
import { canvasOwnerProvider } from "@hypit/canvas/node";
import type { ProjectAssetReference } from "@hypit/media/asset";
import {
  indexNleProject,
  readNleProject,
  rewriteNleAssetPaths,
  sealNleProject,
  serializeNleProject,
  type NleProject,
} from "@hypit/nle";
import { nleProjectOwnerProvider } from "@hypit/nle/node";
import { HypitError, projectCanvasFile, projectTimelineFile, type ProjectHost } from "@hypit/project";

async function readSavedDocument<T>(project: ProjectHost, file: string, parse: (text: string) => T): Promise<T | undefined> {
  try {
    return parse(await readFile(join(project.boundary.root, file), "utf8"));
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new HypitError("precondition", "project-document-invalid", `${file} of the project cannot be read. ${message}`, { cause });
  }
}

/** An open owner has the current edits. Only closed documents are read from disk. */
export async function readNleSnapshot(project: ProjectHost): Promise<NleProject | undefined> {
  return project.documents.current(nleProjectOwnerProvider, projectTimelineFile)?.snapshot().project
    ?? readSavedDocument(project, projectTimelineFile, readNleProject);
}

export async function readCanvasSnapshot(project: ProjectHost): Promise<CanvasDocument | undefined> {
  return project.documents.current(canvasOwnerProvider, projectCanvasFile)?.service.snapshot().document
    ?? readSavedDocument(project, projectCanvasFile, decodeCanvas);
}

export function canvasNodeMedia(document: CanvasDocument, node: CanvasNode): readonly ProjectAssetReference[] {
  const inputs = canvasNodeMediaInputs(node);
  const current = "recipe" in node ? document.results[node.id]?.current : undefined;
  return current?.kind === "media" ? [...inputs, current.media] : inputs;
}

async function* storedDocuments(directory: string): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory() && ![".git", ".hypit", "node_modules", "assets"].includes(entry.name)) {
      yield* storedDocuments(path);
    } else if (entry.isFile() && (entry.name.endsWith(".svml") || entry.name === projectCanvasFile)) {
      yield path;
    }
  }
}

async function writeAtomicText(filePath: string, text: string): Promise<void> {
  const tempPath = join(dirname(filePath), `.hypit-rewrite-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, text, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function assertProjectMediaUnused(
  project: ProjectHost,
  assets: readonly ProjectAssetReference[],
): Promise<void> {
  if (assets.length === 0) return;
  const root = project.boundary.root;
  const targets = new Set(assets.map(asset => resolve(root, asset.path)));
  const uses = new Set<string>();
  const addresses = new Map<string, Promise<string | undefined>>();
  const matches = async (address: string) => {
    if (targets.has(address)) return true;
    if (!address.startsWith(root + sep)) return false;
    let canonical = addresses.get(address);
    if (canonical === undefined) {
      canonical = realpath(address).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      });
      addresses.set(address, canonical);
    }
    const resolved = await canonical;
    return resolved !== undefined && targets.has(resolved);
  };
  const inspectNle = async (document: NleProject, path: string) => {
    const index = indexNleProject(document);
    for (const name of index.assetPaths()) {
      if (await matches(resolve(root, name))) {
        for (const user of index.assetUsers(name)) {
          const label = user.kind === "item"
            ? user.item.id
            : user.kind === "audio-track"
              ? user.track.id
              : user.kind === "audio-bus"
                ? user.bus.id
                : user.kind === "picture-stack"
                  ? user.stack.id
                  : user.kind === "picture-space"
                    ? user.space.id
                    : user.kind === "parameter-record"
                      ? `parameter-record:${user.record.id}`
                      : user.transition.id;
          uses.add(`${path} · ${label}`);
        }
      }
    }
  };
  const inspectCanvas = async (document: CanvasDocument, path: string) => {
    for (const node of document.nodes) {
      for (const reference of canvasNodeMedia(document, node)) {
        if (await matches(resolve(root, reference.path))) uses.add(`${path} · ${node.id}`);
      }
    }
  };
  for await (const file of storedDocuments(root)) {
    const path = relative(root, file).split(sep).join("/");
    try {
      const contents = await readFile(file, "utf8");
      if (path.endsWith(".svml")) await inspectNle(readNleProject(contents), path);
      else await inspectCanvas(decodeCanvas(contents), path);
    } catch (error) {
      throw new Error(`无法检查 ${path} 的素材引用。`, { cause: error });
    }
  }
  for (const { owner, path } of project.documents.observe()) {
    if (owner === nleProjectOwnerProvider.owner) {
      const service = project.documents.current(nleProjectOwnerProvider, path);
      if (service !== undefined) await inspectNle(service.snapshot().project, path);
    } else if (owner === canvasOwnerProvider.owner) {
      const canvas = project.documents.current(canvasOwnerProvider, path);
      if (canvas !== undefined) await inspectCanvas(canvas.service.snapshot().document, path);
    }
  }
  if (uses.size > 0) {
    const locations = [...uses].slice(0, 5).join("、");
    const extra = uses.size > 5 ? `等 ${uses.size} 处` : "";
    throw new Error(`素材仍被引用：${locations}${extra}。请先移除这些引用。`);
  }
}

/**
 * Atomically synchronize Project Asset path rewrites across every open and persisted
 * NLE (`.svml`) and Canvas (`canvas.json`) document inside `project`.
 */
export async function rewriteProjectAssetPaths(
  project: ProjectHost,
  rewrites: ReadonlyMap<string, string>,
): Promise<void> {
  if (rewrites.size === 0) return;
  const root = project.boundary.root;
  const handled = new Set<string>();

  for (const { owner, path } of project.documents.observe()) {
    if (owner === nleProjectOwnerProvider.owner) {
      const service = project.documents.current(nleProjectOwnerProvider, path);
      if (service !== undefined) {
        await service.rewriteAssetPaths(rewrites);
        handled.add(path);
      }
    } else if (owner === canvasOwnerProvider.owner) {
      const canvas = project.documents.current(canvasOwnerProvider, path);
      if (canvas !== undefined) {
        await canvas.service.rewriteAssetPaths(rewrites);
        handled.add(path);
      }
    }
  }

  for await (const file of storedDocuments(root)) {
    const rel = relative(root, file).split(sep).join("/");
    if (handled.has(rel)) continue;
    const contents = await readFile(file, "utf8");
    if (rel.endsWith(".svml")) {
      const parsed = readNleProject(contents);
      const rewritten = rewriteNleAssetPaths(parsed, rewrites);
      if (!rewritten.changed) continue;
      await writeAtomicText(file, serializeNleProject(sealNleProject(rewritten.project)));
      const info = await stat(file).catch(() => undefined);
      const revision = project.files.resourceVersion(file);
      project.notifyDocumentSaved?.(nleProjectOwnerProvider.owner, rel, {
        ...(revision === undefined ? {} : { revision }),
        ...(info === undefined ? {} : { savedAt: info.mtime.toISOString() }),
      });
    } else {
      const parsed = decodeCanvas(contents);
      const rewritten = rewriteCanvasAssetPaths(parsed, rewrites);
      if (!rewritten.changed) continue;
      await writeAtomicText(file, encodeCanvas(rewritten.document));
      const info = await stat(file).catch(() => undefined);
      const revision = project.files.resourceVersion(file);
      project.notifyDocumentSaved?.(canvasOwnerProvider.owner, rel, {
        ...(revision === undefined ? {} : { revision }),
        ...(info === undefined ? {} : { savedAt: info.mtime.toISOString() }),
      });
    }
  }
}
