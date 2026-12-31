import type { ProjectComponentEnvironment } from "./component-environment.js";
import type { ProjectManifest } from "./types.js";

/** Canonical cache-busting version token for a component offering cover file (`poster` / `motion`). */
export function formatComponentMediaVersion(size: number, mtimeMs: number): string {
  return `${size}-${Math.trunc(mtimeMs)}`;
}

export type ProjectComponentSourceKind = "file" | "directory";

export type ProjectComponentDiagnostic = {
  readonly component: string;
  readonly offering?: string;
  /** A missing optional preview leaves the Offering usable. */
  readonly code?: "missing-offering-media";
  readonly path: string;
  readonly message: string;
};

export type ProjectComponentRecord = {
  readonly component: string;
  readonly path: string;
  readonly directory: string;
  readonly sourceKind: ProjectComponentSourceKind;
  readonly clientBundlePath?: string;
};

export type ProjectComponentChange = {
  readonly generation: number;
  readonly environment: ProjectComponentEnvironment;
  readonly diagnostics: readonly ProjectComponentDiagnostic[];
};

export type ProjectComponentListener = (change: ProjectComponentChange) => void;

/**
 * Owner service for a Project's `<project>/components/` source directory, offerings, and live component environment.
 * Symmetric to ProjectAssetService (`<project>/assets/`).
 */
export interface ProjectComponentService {
  readonly environment: ProjectComponentEnvironment;
  readonly generation: number;
  diagnostics(): readonly ProjectComponentDiagnostic[];
  components(): readonly ProjectComponentRecord[];
  componentDirectory(component: string): string | undefined;
  clientBundle?(component: string): string | undefined;
  updateManifest?(manifest: ProjectManifest): Promise<void>;
  refresh(): Promise<void>;
  subscribe(listener: ProjectComponentListener): () => void;
  close(): void;
}
