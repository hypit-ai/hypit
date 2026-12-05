import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  parseProjectManifest,
  serializeProjectManifest,
  type ProjectManifest,
} from "../index.js";
import { projectManifestFile } from "./boundary.js";

export async function readNodeProjectManifest(root: string): Promise<ProjectManifest> {
  return parseProjectManifest(await readFile(resolve(root, projectManifestFile), "utf8"));
}

export async function writeNodeProjectManifest(root: string, manifest: ProjectManifest): Promise<void> {
  const target = resolve(root, projectManifestFile);
  const serialized = serializeProjectManifest(manifest);
  await mkdir(root, { recursive: true });
  const temp = resolve(root, `.hypit.project.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, serialized, "utf8");
    await rename(temp, target);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
