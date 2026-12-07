import { createReadStream } from "node:fs";
import type { NodeProjectAssetService } from "@hypit/media/asset/service/node";
import { mediaTypeFromFile } from "@hypit/render-local/media";
import type { ProjectHost } from "@hypit/project";
import type { MediaReference } from "../index.js";

export async function openProjectMedia(project: ProjectHost, reference: MediaReference) {
  const { resource } = await project.assets.resolveMedia(reference);
  return { mediaType: resource.mediaType, ...(resource.size === undefined ? {} : { size: resource.size }),
    bytes: (async function* () { yield* createReadStream(resource.address); })() };
}

export async function importProjectMedia(
  project: ProjectHost,
  request: { readonly sourcePath: string; readonly sourceName: string; readonly folder?: string },
  signal: AbortSignal,
) {
  const service = project.assets as Partial<NodeProjectAssetService>;
  if (typeof service.adopt !== "function") throw new Error("This Project has no Media adoption Action.");
  const mediaType = mediaTypeFromFile(request.sourceName);
  const result = await service.adopt({ ...request, mediaType }, { signal });
  return { reference: result.reference };
}
