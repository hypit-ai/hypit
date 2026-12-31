import type { CommunitySubmission } from "./community.js";
import type { PackContentsFacts, PackProblem } from "./pack-documents.js";
import type { PackAccess } from "./packs.js";

/** Absolute paths on the local Host. No paths are sent to the community. */
export type PackInput = {
  readonly source: string;
  readonly access?: PackAccess;
  readonly cover?: string;
  readonly preview?: string;
  readonly videos?: readonly string[];
  readonly tags?: readonly string[];
  readonly signal?: AbortSignal;
};

export type PackSubmit = PackInput & {
  /** Refuse changes since local validation. */
  readonly expectedSha256?: string;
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
  /** Assuming this access level and a public listing. Community policy is checked at submission. */
  readonly access: PackAccess;
  readonly publicPreview: {
    readonly archive: readonly string[];
    readonly listing: readonly string[];
  };
  /** Project assets actually present in the archive, including non-previewable formats. */
  readonly assetCount: number;
  readonly problems: readonly PackProblem[];
  /** Static archive facts. The community loads components and determines the final Offerings. */
  readonly contents: PackContentsFacts | null;
  /** Checks that could not be made, and things to know that do not keep the Pack from being submitted. */
  readonly warnings: readonly string[];
};

export type PackSubmissionResult = {
  /** Null when the check on this computer found problems and nothing was uploaded. */
  readonly submission: CommunitySubmission | null;
  readonly warnings: readonly string[];
  readonly problems: readonly PackProblem[];
};

export interface ApplicationPackAuthoringService {
  validate(input: PackInput): Promise<PackValidation>;
  submit(input: PackSubmit): Promise<PackSubmissionResult>;
  update(input: PackUpdate): Promise<PackSubmissionResult>;
}
