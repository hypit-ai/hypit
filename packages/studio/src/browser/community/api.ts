import type {
  BuildPackResult,
  CommunityMe,
  CommunityMyPackState,
  CommunityPackDetail,
  CommunityPackItem,
  CommunitySubmission,
  CommunityTag,
  PackContentsProjection,
  PackDraft as StoredPackDraft,
  PackAccess,
  PackAssetCard,
  PackCommunity,
  PackManifest,
  PackSubmissionResult,
} from "@hypit/application";
import type { LocalizedText } from "@hypit/project";
import { useEffect, useState } from "react";
import {
  ApplicationApiError,
  fetchApplicationJobs,
  fetchJson,
  getTabSurfaceId,
  subscribeApplicationEvents,
  type ApplicationAccountProjection,
} from "../api.js";
import { readableDraft } from "./draft.js";

/*
 * Requests to the local Host for the community windows. HypiHub's community API is reached through
 * `/api/community/*`, where the Host adds the login. The formats are in docs/design/community/API.md of hypihub.
 */

export type { CommunityMe, CommunitySubmission, CommunityTag, PackContentsProjection };

export type CommunityPack = CommunityPackDetail & { readonly contents: { readonly hasAgentFiles?: boolean } };

export type MyPack = CommunityPackItem & CommunityMyPackState;

/** A document while it is being filled in. Undefined fields are left out of the file. */
type Unfinished<Document> = { readonly [Key in keyof Document]?: Document[Key] | undefined };

export type PackVideo = {
  readonly id: string;
  readonly title?: LocalizedText;
  readonly src: string;
  readonly poster?: string;
  readonly aspect?: string;
};

export type PackDisplayDraft = {
  readonly summary?: LocalizedText | undefined;
  readonly cover?: { readonly aspect?: string; readonly focus?: string; readonly poster?: string; readonly preview?: string };
  readonly videos?: readonly PackVideo[];
  readonly cards?: readonly PackAssetCard[];
};

/** A submission directory with the fields its form edits. */
export type PackDraft = Omit<StoredPackDraft, "manifest" | "display" | "community"> & {
  readonly manifest: Unfinished<PackManifest>;
  readonly display: PackDisplayDraft;
  readonly community: Unfinished<PackCommunity>;
};

function community<T>(method: string, path: string, body?: unknown): Promise<T> {
  return fetchJson<T>(`/api/community/${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function postHost<T>(path: string, body: unknown, options: { readonly method?: string; readonly signal?: AbortSignal } = {}): Promise<T> {
  return fetchJson<T>(path, { method: "POST", ...options, body: JSON.stringify(body) });
}

function uploadFile<T>(url: string, file: Blob): Promise<T> {
  return fetchJson<T>(url, { method: "POST", body: file, headers: { "content-type": file.type || "application/octet-stream" } });
}

/** Forwards one request of the community page. Status 0 means it got no answer. */
export async function forwardCommunityRequest(request: {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}): Promise<{ readonly status: number; readonly body: unknown }> {
  try {
    const response = await fetch(`/api/community/${request.path}`, {
      method: request.method,
      headers: {
        ...(request.body === undefined ? {} : { "content-type": "application/json" }),
        "x-hypit-surface": getTabSurfaceId(),
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

export const fetchMe = () => community<CommunityMe>("GET", "me");
export const setHandle = (handle: string) => community<CommunityMe>("PUT", "me", { handle });
export const redeemCode = (code: string) => community<{ readonly packId: string }>("POST", "redeem", { code });
export const fetchSubmission = (id: string) => community<CommunitySubmission>("GET", `submissions/${encodeURIComponent(id)}`);

export async function fetchTags(): Promise<readonly CommunityTag[]> {
  return (await community<{ readonly tags: readonly CommunityTag[] }>("GET", "tags")).tags;
}

export async function fetchMyPacks(): Promise<readonly MyPack[]> {
  return (await community<{ readonly packs: readonly MyPack[] }>("GET", "me/packs")).packs;
}

/** Everything this account has handed in, the latest first. */
export async function fetchMySubmissions(): Promise<readonly CommunitySubmission[]> {
  const { submissions } = await community<{ readonly submissions: readonly CommunitySubmission[] }>("GET", "me/submissions");
  return [...submissions].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Hidden Packs answer 404 publicly and are found with the login. */
function whenVisible<T>(answer: Promise<T>): Promise<T | undefined> {
  return answer.catch((error: unknown) => {
    if (error instanceof ApplicationApiError && [401, 403, 404, 410].includes(error.status)) return undefined;
    throw error;
  });
}

/** Undefined when the Pack does not exist for this account. */
export async function fetchCommunityPack(packId: string): Promise<CommunityPack | undefined> {
  const id = encodeURIComponent(packId);
  return await whenVisible(community<CommunityPack>("GET", `packs/${id}`)) ?? await whenVisible(community<CommunityPack>("GET", `me/packs/${id}`));
}

export function saveProfile(profile: { readonly name?: string; readonly bio?: string }): Promise<{ readonly account: ApplicationAccountProjection }> {
  return postHost("/api/application/account/profile", profile, { method: "PATCH" });
}

export function uploadAvatar(file: Blob): Promise<{ readonly account: ApplicationAccountProjection }> {
  return uploadFile("/api/application/account/avatar", file);
}

export function fetchProjectPackContents(projectId: string): Promise<PackContentsProjection> {
  return fetchJson(`/api/projects/${encodeURIComponent(projectId)}/pack-contents`);
}

export async function fetchPackDraft(directory: string): Promise<PackDraft> {
  return readableDraft(await fetchJson<PackDraft>(`/api/packs/draft?${new URLSearchParams({ directory })}`));
}

/** Creates the submission directory of a project, or updates its project files and keeps what was filled in. */
export async function buildPack(input: {
  readonly projectId: string;
  readonly id: string;
  readonly directory?: string;
  readonly only?: readonly string[];
}, signal: AbortSignal): Promise<PackDraft & Pick<BuildPackResult, "created" | "warnings">> {
  return readableDraft(await postHost<PackDraft & Pick<BuildPackResult, "created" | "warnings">>("/api/packs/build", input, { signal }));
}

/** Downloads a published Pack of this account as a submission directory. */
export async function checkoutPack(packId: string, signal: AbortSignal): Promise<PackDraft> {
  return readableDraft(await postHost<PackDraft>("/api/packs/checkout", { packId }, { signal }));
}

export function savePackDraft(draft: Pick<PackDraft, "directory" | "manifest" | "display" | "community">): Promise<PackDraft> {
  return postHost("/api/packs/draft", {
    directory: draft.directory,
    manifest: draft.manifest,
    display: draft.display,
    community: draft.community,
  }, { method: "PUT" });
}

export async function uploadDraftMedia(directory: string, name: string, file: Blob): Promise<string> {
  const query = new URLSearchParams({ directory, name });
  return (await uploadFile<{ readonly path: string }>(`/api/packs/draft/media?${query}`, file)).path;
}

/** Saves a cover beside an Offering in the submission directory and returns its path. */
export async function uploadOfferingCover(directory: string, component: string, offering: string, file: File): Promise<string> {
  const query = new URLSearchParams({ directory, component, offering, name: file.name });
  return (await uploadFile<{ readonly path: string }>(`/api/packs/draft/cover?${query}`, file)).path;
}

export function deleteDraftMedia(directory: string, path: string): Promise<void> {
  return fetchJson(`/api/packs/draft/media?${new URLSearchParams({ directory, path })}`, { method: "DELETE" });
}

export function draftFileUrl(directory: string, path: string, version: number): string {
  return `/api/packs/draft/file?${new URLSearchParams({ directory, path, v: String(version) })}`;
}

/** Checks, uploads and hands in the directory. Without a submission the local check found problems. */
export function submitPack(directory: string, access: PackAccess | undefined, signal: AbortSignal): Promise<PackSubmissionResult> {
  return postHost("/api/packs/submit", { directory, ...(access === undefined ? {} : { access }) }, { signal });
}

const jobEvents: ReadonlySet<string> = new Set(["jobs.changed"]);

/** Progress from 0 to 1 of a Host job while it runs, or undefined before it has said. */
export function useJobProgress(jobId: string | undefined): number | undefined {
  const [progress, setProgress] = useState<number>();
  useEffect(() => {
    setProgress(undefined);
    if (jobId === undefined) return;
    let active = true;
    const read = () => void fetchApplicationJobs().then(jobs => {
      const next = jobs.find(job => job.id === jobId)?.progress;
      if (active && next !== undefined) setProgress(next);
    }, () => undefined);
    read();
    const unsubscribe = subscribeApplicationEvents(read, { kinds: jobEvents });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [jobId]);
  return progress;
}
