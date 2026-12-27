import type { ProjectPackageEnvironment } from "./package-environment.js";
import type { ProjectManifest } from "./types.js";

export type ProjectComponentSourceKind = "file" | "directory" | "pack";

export type ProjectComponentDiagnostic = {
  readonly id: string;
  readonly package: string;
  readonly path: string;
  readonly message: string;
};

export type ProjectLocalComponentRecord = {
  readonly id: string;
  readonly package: string;
  readonly path: string;
  readonly directory: string;
  readonly sourceKind: ProjectComponentSourceKind;
  readonly clientBundlePath?: string;
};

export type ProjectComponentChange = {
  readonly generation: number;
  readonly environment: ProjectPackageEnvironment;
  readonly diagnostics: readonly ProjectComponentDiagnostic[];
};

export type ProjectComponentListener = (change: ProjectComponentChange) => void;

export type AdoptPackComponentRequest = {
  readonly packId: string;
  readonly slug: string;
  /** Source component directory or single `.ts`/`.tsx`/`.js`/`.mjs` file inside the Pack. */
  readonly sourcePath: string;
  /** Optional sibling `_shared/` directory inside `<pack>/components/_shared/`. */
  readonly sharedDir?: string;
  /** Overwrite an existing adopted copy in `<project>/components/packs/<packId>/<slug>`. */
  readonly overwrite?: boolean;
  /** Refresh component environment immediately after copy (default true; pass false inside batch callers). */
  readonly refresh?: boolean;
};

export type AdoptPackComponentResult = {
  /** Path-derived package name `@<packId>/<slug>`. */
  readonly package: string;
  /** Project-relative adopted path (under `components/packs/<packId>/<slug>`). */
  readonly adoptedPath: string;
  readonly reused: boolean;
};

/**
 * Owner service for a Project's `<project>/components/` source directory and live package environment.
 * Symmetric to ProjectAssetService (`<project>/assets/`).
 */
export interface ProjectComponentService {
  readonly environment: ProjectPackageEnvironment;
  readonly generation: number;
  diagnostics(): readonly ProjectComponentDiagnostic[];
  localComponents(): readonly ProjectLocalComponentRecord[];
  packageDirectory(packageName: string): string | undefined;
  clientBundle?(packageName: string): string | undefined;
  adoptPackComponent?(request: AdoptPackComponentRequest): Promise<AdoptPackComponentResult>;
  updateManifest?(manifest: ProjectManifest): Promise<void>;
  refresh(): Promise<void>;
  subscribe(listener: ProjectComponentListener): () => void;
  close(): void;
}
