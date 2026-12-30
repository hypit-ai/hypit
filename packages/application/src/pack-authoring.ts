import type { LocalizedText, ProjectHost } from "@hypit/project";
import type { CommunitySubmission } from "./community.js";
import type { PackListing, PackProblem } from "./pack-documents.js";
import type { PackAccess, ResolvedPackFile } from "./packs.js";

/** Components and media of a project or of a Pack directory. */
export type PackContentsProjection = {
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
  /** Without the components that come with Hypit and that nobody has changed. */
  readonly components: readonly {
    /** Path below `components/`. */
    readonly component: string;
    /** The timeline uses it. */
    readonly used: boolean;
    readonly offerings: readonly {
      readonly offering: string;
      readonly title: LocalizedText;
      /** Covers as paths in the project or Pack directory. */
      readonly poster?: string;
      readonly motion?: string;
    }[];
  }[];
  /** Showable image, video and audio files under `assets/`. */
  readonly assets: readonly {
    /** Starts with `assets/`. */
    readonly path: string;
    readonly kind: "image" | "video" | "audio";
    readonly bytes: number;
    readonly used: boolean;
  }[];
};

/**
 * A Pack directory (`manifest` from `pack.json`) paired with its external storefront `listing`
 * (cover, demo videos, optional category/tags) stored outside the Pack directory.
 */
export type PackDraft = {
  readonly directory: string;
  readonly packId: string;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly listing: Readonly<Record<string, unknown>>;
  readonly contents: PackContentsProjection;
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
  /** Checks that could not be made, and things to know that do not keep the Pack from being submitted. */
  readonly warnings: readonly string[];
};

export type PackSubmissionResult = {
  /** Null when the check on this computer found problems and nothing was uploaded. */
  readonly submission: CommunitySubmission | null;
  readonly problems: readonly PackProblem[];
};

/** Makes, checks and submits Packs. The Pack directory holds pure Pack files; storefront media is staged outside it. */
export interface ApplicationPackAuthoringService {
  projectContents(project: ProjectHost): Promise<PackContentsProjection>;
  build(input: BuildPackInput): Promise<BuildPackResult>;
  readDraft(directory: string): Promise<PackDraft>;
  /** Replaces `pack.json` inside the Pack directory and/or the external storefront `listing` draft. */
  writeDraft(input: {
    readonly directory: string;
    readonly manifest?: Readonly<Record<string, unknown>>;
    readonly listing?: Readonly<Record<string, unknown>>;
  }): Promise<PackDraft>;
  /** Saves a storefront cover or showcase video outside the Pack directory and returns `listing/<name>`. */
  writeDraftMedia(input: {
    readonly directory: string;
    readonly name: string;
    readonly content: AsyncIterable<Uint8Array>;
  }): Promise<{ readonly path: string }>;
  /**
   * Saves a cover beside the Offering of a component inside the Pack directory, in place of the one it has,
   * and returns its Pack-relative path.
   */
  writeOfferingCover(input: {
    readonly directory: string;
    readonly component: string;
    readonly offering: string;
    /** Name of the chosen file, which says its format. */
    readonly name: string;
    readonly content: AsyncIterable<Uint8Array>;
  }): Promise<{ readonly path: string }>;
  /** Deletes one external storefront file (`listing/...`) or one Offering cover inside the Pack. */
  deleteDraftMedia(directory: string, path: string): Promise<void>;
  /** Resolves an external storefront file (`listing/...`), an Offering cover, or a file under `assets/`. */
  resolveDraftFile(directory: string, path: string): Promise<ResolvedPackFile | undefined>;
  validate(input: {
    readonly directory: string;
    readonly access?: PackAccess;
    readonly listing?: PackListing;
    readonly signal?: AbortSignal;
  }): Promise<PackValidation>;
  /** Checks, uploads the pure Pack archive plus external listing media, and submits for review. */
  submit(input: {
    readonly directory: string;
    readonly access?: PackAccess;
    readonly listing?: PackListing;
    readonly signal?: AbortSignal;
  }): Promise<PackSubmissionResult>;
  /** Downloads a published Pack of this account as a pure Pack directory and restores its external listing draft. */
  checkout(input: { readonly packId: string; readonly directory?: string; readonly signal?: AbortSignal }): Promise<PackDraft>;
}
