import type { ExecutionClientLease } from "@hypit/execution";

export const projectManifestFormat = "hypit.project";

export const projectTimelineFile = "timeline.svml";
export const projectCanvasFile = "canvas.json";
export const projectCommentsFile = "comments.json";

export type ProjectManifest = {
  readonly format: typeof projectManifestFormat;
  readonly name: string;
};

export type HypitComponentContribution = {
  readonly kind: string;
  readonly value: unknown;
};

export type HypitComponentLocalization = {
  readonly defaultLocale: string;
  readonly messages: Readonly<Record<string, Readonly<Record<string, string>>>>;
};

export type HypitComponentOfferingMedia = {
  /** Component-relative path inside `offerings/` (e.g. `offerings/wipe-in.webp`). */
  readonly poster?: string;
  readonly posterVersion?: string;
  /** Component-relative path inside `offerings/` (e.g. `offerings/wipe-in.mp4`). */
  readonly motion?: string;
  readonly motionVersion?: string;
};

export type HypitComponentOffering = {
  readonly id: string;
  readonly title: string | Readonly<Record<string, string>>;
  readonly description?: string | Readonly<Record<string, string>>;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly assets?: Readonly<Record<string, string>>;
  readonly duration?: unknown;
  readonly timing?: unknown;
  readonly media?: HypitComponentOfferingMedia;
  /** True when synthesized automatically because the component has no `offerings/` files. */
  readonly synthetic?: boolean;
};

export type HypitComponentModule = {
  readonly component: string;
  readonly title?: string;
  readonly titleMessage?: string;
  readonly localization?: HypitComponentLocalization;
  readonly contributions: readonly HypitComponentContribution[];
  readonly offerings?: readonly HypitComponentOffering[];
};

export type ProjectBoundary = {
  readonly root: string;
  readonly manifest: ProjectManifest;
};

/** Access granted by Hypit Execution for the lifetime of one ProjectHost. */
export type ProjectExecutionClientLease = ExecutionClientLease;
