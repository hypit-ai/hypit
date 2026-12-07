import type { BigIntStats } from "node:fs";
import { link, mkdir, mkdtemp, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectMediaLibraryFile, ProjectMediaLibraryRevisionConflict } from "../library.js";
import type { ProjectAssetCollectionAdapter } from "../types.js";

const absent = "absent";
/** The library file as the operating system identifies it: modification time, size and file node. */
const revisionOf = (stats: BigIntStats) => `${stats.mtimeNs}-${stats.size}-${stats.ino}`;

export function nodeMediaLibraryFile(directory: string): Pick<ProjectAssetCollectionAdapter, "readLibrary" | "writeLibrary"> {
  const path = join(directory, projectMediaLibraryFile);
  const readLibrary = async () => {
    try {
      const handle = await open(path, "r");
      try {
        const source = await handle.readFile("utf8");
        return { revision: revisionOf(await handle.stat({ bigint: true })), source };
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { revision: absent };
      throw error;
    }
  };
  return {
    readLibrary,
    async writeLibrary(source, expectedRevision) {
      await mkdir(directory, { recursive: true });
      const staging = await mkdtemp(join(directory, ".hypit-media-library-"));
      const temporary = join(staging, projectMediaLibraryFile);
      try {
        await writeFile(temporary, source, { encoding: "utf8", flag: "wx" });
        const written = revisionOf(await stat(temporary, { bigint: true }));
        const current = await stat(path, { bigint: true }).then(revisionOf, (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return absent;
          throw error;
        });
        if (current !== expectedRevision) throw new ProjectMediaLibraryRevisionConflict();
        if (expectedRevision === absent) {
          await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "EEXIST") throw new ProjectMediaLibraryRevisionConflict();
            throw error;
          });
        } else {
          await rename(temporary, path);
        }
        return written;
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
  };
}
