import type { ExecutionClientLease } from "@hypit/execution";

export const projectManifestFormat = "hypit.project";

export const projectTimelineFile = "timeline.svml";
export const projectCanvasFile = "canvas.json";
export const projectCommentsFile = "comments.json";

export type ProjectWorkspaceMode = "canvas" | "timeline" | "comments";
export const defaultProjectWorkspaceMode: ProjectWorkspaceMode = "timeline";

export type ProjectCanonicalFiles = {
  readonly timeline: boolean;
  readonly canvas: boolean;
  readonly comments: boolean;
};

export type ProjectStandardLibrarySelection = "default" | "none";

export type ProjectPackageSelection = {
  readonly name: string;
  /** Exact version pin for Official Global Library packages resolved from `<data-root>/library/`. */
  readonly version?: string;
  readonly catalog: readonly string[];
};

export type ProjectManifest = {
  readonly format: typeof projectManifestFormat;
  readonly name: string;
  readonly standardLibrary?: ProjectStandardLibrarySelection;
  readonly packages: readonly ProjectPackageSelection[];
};

export type HypitPackageContribution = {
  readonly kind: string;
  readonly value: unknown;
};

export type HypitPackageCatalogOffering = {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly titleMessage?: string;
  readonly subcategory?: string;
  readonly preview?: { readonly poster: string; readonly motion?: string };
  readonly value: unknown;
};

export type HypitPackageLocalization = {
  readonly defaultLocale: string;
  readonly messages: Readonly<Record<string, Readonly<Record<string, string>>>>;
};

export type HypitPackageModule = {
  readonly package: string;
  readonly localization?: HypitPackageLocalization;
  readonly contributions: readonly HypitPackageContribution[];
  readonly catalog: readonly HypitPackageCatalogOffering[];
};

export type ProjectBoundary = {
  readonly root: string;
  readonly manifest: ProjectManifest;
};

/** Access granted by an AIGC Execution Environment for the lifetime of one ProjectHost. */
export type ProjectExecutionClientLease = ExecutionClientLease;

export type ProjectExecutionClient = ProjectExecutionClientLease & {
  readonly environment: string;
};
