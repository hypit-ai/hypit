import { randomUUID } from "node:crypto";
import { link, open, rename, rm, stat, type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { prepareNodeProjectFile, resolveNodeProjectFile } from "@hypit/project/node";
import { CanvasError, decodeCanvas, encodeCanvas, type CanvasDocument } from "./document.js";
import type { CanvasSnapshot, CanvasStore } from "./service.js";

export async function canvasPath(root: string, path: string): Promise<string> {
  if (!path.endsWith(".json")) throw new CanvasError("invalid-path", "Canvas path must end in .json.");
  const { path: canonical } = await resolveNodeProjectFile(root, path, "Canvas document");
  if (!canonical.endsWith(".json")) throw new CanvasError("invalid-path", "Canvas path must address a .json file.");
  return canonical;
}

export async function prepareProjectDestination(root: string, path: string): Promise<string> {
  return (await prepareNodeProjectFile(root, path, { label: "Canvas destination", createDirectories: true })).address;
}

function temporary(path: string): string {
  return resolve(dirname(path), `.${basename(path)}.${randomUUID()}.writing`);
}

export async function writeNewDocument(path: string, contents: string): Promise<void> {
  const staging = temporary(path);
  try {
    await writeNew(staging, contents);
    await link(staging, path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new CanvasError("destination-exists", "A document already exists at this destination.");
    }
    throw error;
  } finally { await rm(staging, { force: true }); }
}

/** The saved file as the operating system identifies it: modification time, size and file node. */
function identityOf(stats: BigIntStats): string {
  return `${stats.mtimeNs}-${stats.size}-${stats.ino}`;
}

async function writeNew(path: string, contents: string): Promise<string> {
  const handle: FileHandle = await open(path, "wx");
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    return identityOf(await handle.stat({ bigint: true }));
  } finally { await handle.close(); }
}

export function canvasFileStore(
  root: string,
  path: string,
  options: { readonly onSaved?: () => void } = {},
): CanvasStore {
  const target = resolve(root, path);
  async function checkPath(): Promise<void> {
    if (await canvasPath(root, path) !== path) throw new CanvasError("invalid-path", "The Canvas file changed location. Reopen it.");
  }
  async function revision(): Promise<string> {
    await checkPath();
    return identityOf(await stat(target, { bigint: true }));
  }
  async function read(): Promise<CanvasSnapshot> {
    await checkPath();
    const handle = await open(target, "r");
    try {
      const contents = await handle.readFile("utf8");
      return { revision: identityOf(await handle.stat({ bigint: true })), document: decodeCanvas(contents) };
    } finally { await handle.close(); }
  }
  async function write(expected: string, document: CanvasDocument): Promise<CanvasSnapshot> {
    const staging = temporary(target);
    try {
      const saved = await writeNew(staging, encodeCanvas(document));
      if (await revision() !== expected) {
        throw new CanvasError("revision-conflict", "The Canvas file changed on disk. Read the current revision and retry.");
      }
      await rename(staging, target);
      options.onSaved?.();
      return { revision: saved, document };
    } finally { await rm(staging, { force: true }); }
  }
  return { revision, read, write };
}
