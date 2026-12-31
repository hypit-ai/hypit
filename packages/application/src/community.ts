import type { ErrorCategory, LocalizedText } from "@hypit/project";
import type { PackProblem } from "./pack-documents.js";
import type { PackAccess } from "./packs.js";

/*
 * The community of HypiHub. Formats are those of docs/design/community/API.md in the hypihub repository.
 */

export type CommunityRequestInit = {
  readonly method?: string;
  readonly body?: string | Uint8Array;
  readonly contentType?: string;
  readonly signal?: AbortSignal;
};

export interface ApplicationCommunityService {
  /** Whether an account is signed in, so that requests carry its access token. */
  signedIn(): Promise<boolean>;
  /**
   * Sends one request to HypiHub with the access token of the account, if there is one, and returns the answer as it
   * is. `path` starts with `/v1/community/` or is `/v1/profile` or `/v1/profile/avatar`; others are refused. Without
   * an answer it throws a `CommunityRequestError`.
   */
  send(path: string, init?: CommunityRequestInit): Promise<Response>;
  /** The JSON of a successful answer. Any other answer becomes a `CommunityRequestError`. */
  request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown; readonly signal?: AbortSignal }): Promise<T>;
}

/** A request HypiHub refused, with its own status, code and message. */
export class CommunityRequestError extends Error {
  readonly category: ErrorCategory;
  readonly owner = "community";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: { readonly unlockUrl?: string; readonly access?: string; readonly retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = "CommunityRequestError";
    this.category = communityErrorCategory(status);
  }

  /** The refusal in an answer that was not successful. */
  static async of(answer: Response): Promise<CommunityRequestError> {
    const body = await answer.json().catch(() => undefined) as { readonly error?: Readonly<Record<string, unknown>> } | undefined;
    const { code, message, unlockUrl, access } = body?.error ?? {};
    const retryAfter = Number(answer.headers.get("retry-after") ?? Number.NaN);
    return new CommunityRequestError(
      answer.status,
      typeof code === "string" ? code : "community_request_failed",
      typeof message === "string" && message.length > 0 ? message : `HypiHub answered with HTTP ${answer.status}.`,
      {
        ...(typeof unlockUrl === "string" ? { unlockUrl } : {}),
        ...(typeof access === "string" ? { access } : {}),
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: Math.ceil(retryAfter) } : {}),
      },
    );
  }
}

export function communityErrorCategory(status: number): ErrorCategory {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404 || status === 410) return "not-found";
  if (status === 409) return "conflict";
  if (status === 408 || status === 429 || status >= 500) return "unavailable";
  return "invalid-request";
}

export type CommunityAuthor = { readonly handle: string; readonly name: string; readonly avatarUrl: string | null };

export type CommunityMe = {
  readonly handle: string | null;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly bio: string;
  readonly blocked: boolean;
  /** False while the community takes no submissions from this account. */
  readonly canSubmit: boolean;
  readonly canPublishRestricted: boolean;
};

export type CommunityPackItem = {
  readonly id: string;
  readonly title: LocalizedText;
  readonly summary: LocalizedText;
  readonly author: CommunityAuthor;
  readonly category: string;
  readonly tags: readonly string[];
  readonly access: PackAccess;
  readonly stats: { readonly installs: number; readonly likes: number; readonly favorites: number; readonly views: number };
  readonly version: number;
  readonly bytes: number;
  readonly approvedAt: string;
  readonly hasTimeline: boolean;
  readonly hasComponents: boolean;
  readonly hasSkill: boolean;
};

export type CommunityPackVersion = {
  readonly version: number;
  readonly approvedAt: string;
  readonly bytes: number;
  readonly live: boolean;
  readonly hasComponents: boolean;
  readonly hasSkill: boolean;
  readonly hasAgentFiles: boolean;
};

export type CommunityPackDetail = {
  readonly id: string;
  readonly manifest: {
    readonly title: LocalizedText;
    readonly summary?: LocalizedText;
    readonly description?: LocalizedText;
    readonly prompt?: LocalizedText;
  };
  readonly community: {
    readonly category?: string;
    readonly tags?: readonly string[];
    readonly cover?: { readonly aspect?: string; readonly focus?: string; readonly poster?: string; readonly preview?: string };
    readonly videos?: readonly { readonly id: string; readonly title?: LocalizedText; readonly src: string; readonly poster?: string; readonly aspect?: string }[];
  };
  readonly contents: {
    readonly hasTimeline?: boolean;
    readonly hasComponents?: boolean;
    readonly hasSkill?: boolean;
    readonly hasAgentFiles?: boolean;
  };
  readonly access: PackAccess;
  readonly author: CommunityAuthor;
  readonly mediaBaseUrl: string;
  readonly skillUrl: string | null;
  readonly version: number;
  readonly bytes: number;
  readonly approvedAt: string;
};

export type CommunityMyPackState = {
  readonly owned: boolean;
  readonly status: "active" | "unpublished" | "removed";
  readonly visibility: "public" | "entitled";
  readonly liveVersion: number | null;
  readonly reason: string | null;
};

export type CommunityTag = {
  readonly id: string;
  readonly names: Readonly<Record<string, string>>;
  readonly count: number;
};

export type CommunitySubmission = {
  readonly id: string;
  readonly packId: string;
  readonly status: string;
  readonly version: number | null;
  readonly title: LocalizedText | null;
  readonly coverUrl: string | null;
  readonly access: PackAccess;
  readonly problems: readonly PackProblem[];
  readonly warnings?: readonly string[];
  /** Why it was returned or taken down. */
  readonly reason: string | null;
  readonly createdAt: string;
  readonly approvedAt: string | null;
};
