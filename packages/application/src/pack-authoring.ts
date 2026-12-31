import type { LocalizedText, ProjectHost } from "@hypit/project";
import type { CommunitySubmission } from "./community.js";
import type { PackProblem } from "./pack-documents.js";
import type { PackAccess } from "./packs.js";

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

/** Absolute paths on the local Host. No paths are sent to the community. */
export type PackInput = {
  readonly source: string;
  /** Refuse changes between a preview and its explicit confirmation. */
  readonly expectedSha256?: string;
  readonly cover?: string;
  readonly preview?: string;
  readonly videos?: readonly string[];
  readonly tags?: readonly string[];
  readonly access?: PackAccess;
  readonly signal?: AbortSignal;
};

export type PackUpdate = Omit<PackInput, "source" | "access"> & {
  readonly packId: string;
  readonly source?: string;
  readonly baseVersion?: number;
  readonly remove?: readonly string[];
  readonly appendVideos?: readonly string[];
};

export type PackValidation = {
  readonly sha256?: string;
  readonly packId?: string;
  readonly paths: readonly string[];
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

export interface ApplicationPackAuthoringService {
  projectContents(project: ProjectHost): Promise<PackContentsProjection>;
  validate(input: PackInput): Promise<PackValidation>;
  submit(input: PackInput): Promise<PackSubmissionResult>;
  update(input: PackUpdate): Promise<PackSubmissionResult>;
}
