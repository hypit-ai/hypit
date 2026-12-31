import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  HypitError,
  parseProjectManifest,
  serializeProjectManifest,
  type ProjectManifest,
} from "../index.js";
import { projectManifestFile } from "./boundary.js";

export async function readNodeProjectManifest(root: string): Promise<ProjectManifest> {
  let raw: string;
  try {
    raw = await readFile(resolve(root, projectManifestFile), "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      throw new HypitError("not-found", "project-manifest-not-found", `Project manifest ${projectManifestFile} does not exist.`, { cause });
    }
    throw cause;
  }
  return parseProjectManifest(raw);
}

export async function writeNodeProjectManifest(root: string, manifest: ProjectManifest, mode: "create" | "replace" = "replace"): Promise<void> {
  const target = resolve(root, projectManifestFile);
  const serialized = serializeProjectManifest(manifest);
  await mkdir(root, { recursive: true });
  const temp = resolve(root, `.hypit.project.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, serialized, "utf8");
    if (mode === "create") await link(temp, target);
    else await rename(temp, target);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
