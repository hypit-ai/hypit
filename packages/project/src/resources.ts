import type { MediaAssetReference, ProjectAssetReference } from "@hypit/media/asset";
import type { ProjectAssetService } from "@hypit/media/asset/service";

export type ProjectHostResource = {
  readonly token: string;
  readonly mediaType: string;
  readonly size?: number;
};

export type ProjectHostResourceResolution = {
  readonly address: string;
  readonly mediaType: string;
  readonly size?: number;
};

type ResolvePackageFile = (packageName: string, path: string) => { readonly address: string; readonly size: number };

/** Project-scoped capability addresses for resources exposed by trusted product adapters. */
export class ProjectResourceGateway {
  readonly #assets: ProjectAssetService;
  readonly #resources = new Map<string, ProjectHostResourceResolution>();
  #closed = false;

  constructor(assets: ProjectAssetService, private readonly resolvePackageFile?: ResolvePackageFile) {
    this.#assets = assets;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Project Resource Gateway is closed.");
  }

  async openMedia(reference: MediaAssetReference): Promise<ProjectHostResource> {
    this.#assertOpen();
    const resolved = await this.#assets.resolveMedia(reference);
    this.#assertOpen();
    return this.#register(resolved.resource);
  }

  async openAsset(reference: ProjectAssetReference): Promise<ProjectHostResource> {
    this.#assertOpen();
    const resolved = await this.#assets.resolveAsset(reference);
    this.#assertOpen();
    return this.#register({ address: resolved.address, mediaType: resolved.mediaType, size: resolved.size });
  }

  openPackageFile(packageName: string, path: string, mediaType: string): ProjectHostResource {
    this.#assertOpen();
    if (this.resolvePackageFile === undefined) throw new Error("Project package resources are unavailable.");
    return this.#register({ ...this.resolvePackageFile(packageName, path), mediaType });
  }

  /** Register a Host-resolved file (e.g. a cached preview proxy or lossless remux) under a session-revocable token. */
  openResolvedResource(resource: ProjectHostResourceResolution): ProjectHostResource {
    this.#assertOpen();
    return this.#register(resource);
  }

  resolvePackageFilePath(packageName: string, path: string): { readonly address: string; readonly size: number } {
    this.#assertOpen();
    if (this.resolvePackageFile === undefined) throw new Error("Project package resources are unavailable.");
    return this.resolvePackageFile(packageName, path);
  }

  #register(resource: ProjectHostResourceResolution): ProjectHostResource {
    let token: string;
    do token = globalThis.crypto.randomUUID();
    while (this.#resources.has(token));
    this.#resources.set(token, structuredClone(resource));
    return {
      token,
      mediaType: resource.mediaType,
      ...(resource.size === undefined ? {} : { size: resource.size }),
    };
  }

  resolve(token: string): ProjectHostResourceResolution {
    this.#assertOpen();
    const resource = this.#resources.get(token);
    if (resource === undefined) throw new Error(`Unknown Project resource token ${token}.`);
    return structuredClone(resource);
  }

  revoke(token: string): void {
    if (this.#closed) return;
    this.#resources.delete(token);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#resources.clear();
  }
}

export function openProjectResourceGateway(
  assets: ProjectAssetService,
  resolvePackageFile?: ResolvePackageFile,
): ProjectResourceGateway {
  return new ProjectResourceGateway(assets, resolvePackageFile);
}
