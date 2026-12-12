import type { MediaSourcePreviewBlock, MediaSourcePreviewRequest } from "../../../index.js";
import type { ProjectAssetService } from "../index.js";
import type { ProjectMediaViewExecutor, ProjectMediaViews } from "../views.js";

/** Direct single-owner media source preview reader backed by persistent local cache (zero temp files). */
export class NodeProjectMediaViews implements ProjectMediaViews {
  #closed = false;

  constructor(
    private readonly media: ProjectAssetService,
    private readonly executor: ProjectMediaViewExecutor,
  ) {}

  async readSourcePreview(
    request: MediaSourcePreviewRequest & { readonly media: string },
    signal: AbortSignal,
  ): Promise<readonly (MediaSourcePreviewBlock & { readonly bytes?: Uint8Array })[]> {
    if (this.#closed) throw new Error("Project Media views are closed.");
    signal.throwIfAborted();
    const resolved = await this.media.resolveMedia({ path: request.media });
    signal.throwIfAborted();
    return await this.executor.sourcePreview(resolved, request, signal);
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.executor.close();
  }
}
