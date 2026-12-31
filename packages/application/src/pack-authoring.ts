import type { CommunitySubmission } from "./community.js";
import type { PackContentsFacts, PackProblem } from "./pack-documents.js";
import type { PackAccess } from "./packs.js";

/** Absolute paths on the local Host. No paths are sent to the community. */
export type PackInput = {
  readonly source: string;
  readonly cover?: string;
  readonly preview?: string;
  readonly videos?: readonly string[];
  readonly tags?: readonly string[];
  readonly signal?: AbortSignal;
};

export type PackSubmit = PackInput & {
  /** Refuse changes since local validation. */
  readonly expectedSha256?: string;
  readonly access?: PackAccess;
};

export type PackUpdate = Omit<PackSubmit, "source" | "access"> & {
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
  /** Project assets actually present in the archive, including non-previewable formats. */
  readonly assetCount: number;
  readonly problems: readonly PackProblem[];
  /** What the server will extract from the Pack, or null when it cannot be read. */
  readonly contents: PackContentsFacts | null;
  /** Checks that could not be made, and things to know that do not keep the Pack from being submitted. */
  readonly warnings: readonly string[];
};

export type PackSubmissionResult = {
  /** Null when the check on this computer found problems and nothing was uploaded. */
  readonly submission: CommunitySubmission | null;
  readonly problems: readonly PackProblem[];
};

export interface ApplicationPackAuthoringService {
  validate(input: PackInput): Promise<PackValidation>;
  submit(input: PackSubmit): Promise<PackSubmissionResult>;
  update(input: PackUpdate): Promise<PackSubmissionResult>;
}
