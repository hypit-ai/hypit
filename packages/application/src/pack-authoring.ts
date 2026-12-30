import type { PackAccess, PackLocalizedText, PackProblem, ProjectHost } from "@hypit/project";
import type { CommunitySubmission } from "./community.js";
import type { ResolvedPackLocalFile } from "./packs.js";

/** Components and media of a project or of a submission directory. */
export type PackContentsProjection = {
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
  readonly components: readonly {
    readonly package: string;
    /** The timeline uses it, itself or through another component. */
    readonly used: boolean;
    readonly offerings: readonly { readonly offering: string; readonly title: PackLocalizedText }[];
  }[];
  /** Media that can be shown as a card. */
  readonly assets: readonly {
    /** Starts with `assets/`. */
    readonly path: string;
    readonly kind: "image" | "video" | "audio";
    readonly bytes: number;
    readonly used: boolean;
  }[];
};

/** Something in a submission directory that comes from a Pack which not everyone may install. */
export type RestrictedPackContent = {
  readonly kind: "component" | "asset";
  readonly name: string;
  readonly packId: string;
};

/** A submission directory: its three JSON files, which may still be incomplete, and what it contains. */
export type PackDraft = {
  readonly directory: string;
  readonly packId: string;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly display: Readonly<Record<string, unknown>>;
  readonly community: Readonly<Record<string, unknown>>;
  readonly contents: PackContentsProjection;
  readonly restricted: readonly RestrictedPackContent[];
};

export type BuildPackInput = {
  readonly project: ProjectHost;
  /** Second half of the Pack ID. The first half is the username of the author. */
  readonly id: string;
  /** Defaults to `<id>-pack` beside the project, with a number added when something else is there. */
  readonly directory?: string;
  /** Pack only these components and assets, without the timeline and the canvas. */
  readonly only?: readonly string[];
  /** Components and assets to add to the ones that are in use. */
  readonly include?: readonly string[];
  readonly signal?: AbortSignal;
};

export type BuildPackResult = PackDraft & {
  /** False when the directory existed and only its generated files were replaced. */
  readonly created: boolean;
  /** Things to know that do not keep the Pack from being built. */
  readonly warnings: readonly string[];
};

export type PackValidation = {
  readonly problems: readonly PackProblem[];
  /** What the server will extract from the Pack, or null when it cannot be read. */
  readonly contents: Readonly<Record<string, unknown>> | null;
  /** Checks that need the community and could not be made. */
  readonly warnings: readonly string[];
};

export type PackSubmissionResult = {
  /** Null when the check on this computer found problems and nothing was uploaded. */
  readonly submission: CommunitySubmission | null;
  readonly problems: readonly PackProblem[];
};

/** Makes, checks and submits Packs. A submission directory holds everything about one Pack. */
export interface ApplicationPackAuthoringService {
  projectContents(project: ProjectHost): Promise<PackContentsProjection>;
  build(input: BuildPackInput): Promise<BuildPackResult>;
  readDraft(directory: string): Promise<PackDraft>;
  /** Replaces the given JSON files. */
  writeDraft(input: {
    readonly directory: string;
    readonly manifest?: Readonly<Record<string, unknown>>;
    readonly display?: Readonly<Record<string, unknown>>;
    readonly community?: Readonly<Record<string, unknown>>;
  }): Promise<PackDraft>;
  /** Saves a file as `media/<name>` and returns that path. */
  writeDraftMedia(input: {
    readonly directory: string;
    readonly name: string;
    readonly content: AsyncIterable<Uint8Array>;
  }): Promise<{ readonly path: string }>;
  /** Deletes one file under `media/`. */
  deleteDraftMedia(directory: string, path: string): Promise<void>;
  /** An image, video or audio file under `media/` or `assets/`. */
  resolveDraftFile(directory: string, path: string): Promise<Omit<ResolvedPackLocalFile, "packId"> | undefined>;
  validate(input: { readonly directory: string; readonly access?: PackAccess; readonly signal?: AbortSignal }): Promise<PackValidation>;
  /** Checks, uploads and hands in a directory. The result of the check on the server follows on the submission. */
  submit(input: { readonly directory: string; readonly access?: PackAccess; readonly signal?: AbortSignal }): Promise<PackSubmissionResult>;
  /** Downloads a published Pack of this account as a submission directory. */
  checkout(input: { readonly packId: string; readonly directory?: string; readonly signal?: AbortSignal }): Promise<PackDraft>;
}
