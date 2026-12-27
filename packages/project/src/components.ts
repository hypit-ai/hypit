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
  updateManifest?(manifest: ProjectManifest): Promise<void>;
  refresh(): Promise<void>;
  subscribe(listener: ProjectComponentListener): () => void;
  close(): void;
}
