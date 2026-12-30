import type { LocalizedText, ProjectHost } from "@hypit/project";
import type { CommunitySubmission } from "./community.js";
import type { PackProblem } from "./pack-documents.js";
import type { PackAccess, ResolvedPackFile } from "./packs.js";

/** Components and media of a project or of a submission directory. */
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
      /** Covers as paths in the project or the submission directory. */
      readonly poster?: string;
      readonly motion?: string;
    }[];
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
  /** Path in the Pack that was built, without `components/` or `assets/`. */
  readonly name: string;
  /** The Pack it came from. */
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
  /** Checks that could not be made, and things to know that do not keep the Pack from being submitted. */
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
  /**
   * Saves a cover beside the Offering of a component, in place of the one it has, and returns its path. The community
   * shows Offerings that have a picture.
   */
  writeOfferingCover(input: {
    readonly directory: string;
    readonly component: string;
    readonly offering: string;
    /** Name of the chosen file, which says its format. */
    readonly name: string;
    readonly content: AsyncIterable<Uint8Array>;
  }): Promise<{ readonly path: string }>;
  /** Deletes one file under `media/` or one cover of an Offering. */
  deleteDraftMedia(directory: string, path: string): Promise<void>;
  /** An image, video or audio file under `media/` or `assets/`, or the cover of an Offering. */
  resolveDraftFile(directory: string, path: string): Promise<ResolvedPackFile | undefined>;
  validate(input: { readonly directory: string; readonly access?: PackAccess; readonly signal?: AbortSignal }): Promise<PackValidation>;
  /** Checks, uploads and hands in a directory. The result of the check on the server follows on the submission. */
  submit(input: { readonly directory: string; readonly access?: PackAccess; readonly signal?: AbortSignal }): Promise<PackSubmissionResult>;
  /** Downloads a published Pack of this account as a submission directory. */
  checkout(input: { readonly packId: string; readonly directory?: string; readonly signal?: AbortSignal }): Promise<PackDraft>;
}
