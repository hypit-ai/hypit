import type { ProjectPackageEnvironment } from "./package-environment.js";
import type { ProjectManifest } from "./types.js";

export type ProjectComponentSourceKind = "file" | "directory" | "library";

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

export type AdoptLibraryPackageRequest = {
  readonly packageName: string;
  readonly version: string;
  readonly sourceDir: string;
  /** Optional catalog offering id required to exist in the adopted package (triggers safe upgrade if missing). */
  readonly requiredOffering?: string;
  /** Overwrite local edits when upgrading an existing adopted package. */
  readonly forceUpgrade?: boolean;
};

export type AdoptLibraryPackageResult = {
  /** Project-relative adopted directory (under `components/library/<safePkg>`). */
  readonly adoptedPath: string;
  readonly version: string;
  readonly reused: boolean;
  readonly upgraded: boolean;
};

export class ProjectLibraryPackageConflictError extends Error {
  readonly category = "conflict";
  readonly code = "library-package-modified";
  constructor(
    readonly packageName: string,
    readonly adoptedPath: string,
    readonly requiredOffering?: string,
  ) {
    super(
      requiredOffering === undefined
        ? `Project component package ${packageName} (${adoptedPath}) was modified locally.`
        : `Project component package ${packageName} (${adoptedPath}) was modified locally and does not provide offering "${requiredOffering}".`,
    );
    this.name = "ProjectLibraryPackageConflictError";
  }
}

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
  adoptLibraryPackage?(request: AdoptLibraryPackageRequest): Promise<AdoptLibraryPackageResult>;
  updateManifest?(manifest: ProjectManifest): Promise<void>;
  refresh(): Promise<void>;
  subscribe(listener: ProjectComponentListener): () => void;
  close(): void;
}
