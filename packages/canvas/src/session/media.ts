import { createReadStream } from "node:fs";
import type { ProjectHost } from "@hypit/project";
import type { MediaReference } from "../index.js";

export async function openProjectMedia(project: ProjectHost, reference: MediaReference) {
  const { resource } = await project.assets.resolveMedia(reference);
  return { mediaType: resource.mediaType, ...(resource.size === undefined ? {} : { size: resource.size }),
    bytes: (async function* () { yield* createReadStream(resource.address); })() };
}
