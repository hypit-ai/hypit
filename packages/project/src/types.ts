import type { ExecutionClientLease } from "@hypit/execution";

export const projectManifestFormat = "hypit.project";

export type ProjectStandardLibrarySelection = "default" | "none";

export type ProjectPackageSelection = {
  readonly name: string;
  readonly catalog: readonly string[];
};

export type ProjectManifest = {
  readonly format: typeof projectManifestFormat;
  readonly name: string;
  readonly standardLibrary?: ProjectStandardLibrarySelection;
  readonly packages: readonly ProjectPackageSelection[];
};

/** One owner's document kind, declared by the distribution that composes the owner. */
export type ProjectDocumentKind = {
  readonly owner: string;
  readonly suffix: string;
  /** Reads the display title of one document; the file name is used when absent or unreadable. */
  readonly title?: (address: string) => Promise<string | undefined>;
};

export type ProjectDiscoveredDocument = {
  readonly owner: string;
  readonly path: string;
  readonly title: string;
  readonly modifiedAt: string;
  readonly open: boolean;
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
