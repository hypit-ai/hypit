import type { NodeProjectAssetService } from "@hypit/media/asset/service/node";
import { mediaTypeFromFile } from "@hypit/render-local/media";
import type { ProjectHost } from "@hypit/project";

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
