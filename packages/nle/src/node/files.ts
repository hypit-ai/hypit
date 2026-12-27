import { randomUUID } from "node:crypto";
import { open, rename, rm, stat, type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { HypitError, type ProjectHostContext } from "@hypit/project";
import { resolveNodeProjectFile } from "@hypit/project/node";
import {
  NleRevisionConflict,
  readNleProject,
  serializeNleProject,
  type NleProject,
  type NleSnapshot,
  type NleStore,
} from "../index.js";

function identityOf(stats: BigIntStats): string {
  return `${stats.mtimeNs}-${stats.size}-${stats.ino}`;
}

function temporaryPath(path: string): string {
  return resolve(dirname(path), `.${basename(path)}.${randomUUID()}.writing`);
}

async function resolveDocumentAddress(context: ProjectHostContext, path: string): Promise<string> {
  const file = await resolveNodeProjectFile(context.boundary.root, path, "NLE document").catch(error => {
    if (
      (error instanceof Error && "code" in error && error.code === "ENOENT")
      || (error instanceof HypitError && error.category === "not-found")
    ) {
      throw new NleRevisionConflict(`NLE document is missing on disk: ${path}`, { path }, { cause: error });
    }
    throw error;
  });
  if (file.path !== path) {
    throw new NleRevisionConflict(`NLE document changed location on disk: ${path}`, { path });
  }
  return file.address;
}

async function writeStagingFile(path: string, contents: string): Promise<void> {
  const handle: FileHandle = await open(path, "wx");
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Local write-through file store for `timeline.svml`.
 * Uses atomic `write + fsync + rename`, verifies `revision` before replacing,
 * and stats the target path *after* `rename` for cross-platform metadata stability.
 */
export function nleFileStore(context: ProjectHostContext, path: string): NleStore {
  async function revision(): Promise<string> {
    const address = await resolveDocumentAddress(context, path);
    return identityOf(await stat(address, { bigint: true }));
  }

  async function read(): Promise<NleSnapshot> {
    const address = await resolveDocumentAddress(context, path);
    const handle = await open(address, "r");
    try {
      const contents = await handle.readFile("utf8");
      const stats = await handle.stat({ bigint: true });
      return {
        revision: identityOf(stats),
        project: readNleProject(contents),
      };
    } finally {
      await handle.close();
    }
  }

  async function write(expectedRevision: string, project: NleProject): Promise<NleSnapshot> {
    const address = await resolveDocumentAddress(context, path);
    const contents = serializeNleProject(project);
    const staging = temporaryPath(address);
    try {
      await writeStagingFile(staging, contents);
      const currentRev = await revision();
      if (currentRev !== expectedRevision) {
        throw new NleRevisionConflict(
          `NLE document changed on disk: ${path}`,
          { path, expected: expectedRevision, actual: currentRev },
        );
      }
      await rename(staging, address);
      const finalRev = identityOf(await stat(address, { bigint: true }));
      context.notifyDocumentSaved?.("nle.project", path, {
        revision: finalRev,
        savedAt: new Date().toISOString(),
      });
      return { revision: finalRev, project };
    } finally {
      await rm(staging, { force: true });
    }
  }

  return { revision, read, write };
}
