import type {
  BuildPackResult,
  CommunityMe,
  CommunityMyPackState,
  CommunityPackDetail,
  CommunityPackItem,
  CommunitySubmission,
  CommunityTag,
  PackAccess,
  PackContentsProjection,
  PackDraft as StoredPackDraft,
  PackListing,
  PackListingVideo,
  PackManifest,
  PackSubmissionResult,
} from "@hypit/application";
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

export type { CommunityMe, CommunitySubmission, CommunityTag, PackContentsProjection, PackListingVideo as PackVideo };

export type CommunityPack = CommunityPackDetail;

export type MyPack = CommunityPackItem & CommunityMyPackState;

/** A document while it is being filled in. Undefined fields are left out of the file. */
type Unfinished<Document> = { readonly [Key in keyof Document]?: Document[Key] | undefined };

export type PackListingDraft = Unfinished<PackListing>;

/** A Pack directory (`manifest` from `pack.json`) paired with its external storefront `listing`. */
export type PackDraft = Omit<StoredPackDraft, "manifest" | "listing"> & {
  readonly manifest: Unfinished<PackManifest>;
  readonly listing: PackListingDraft;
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

/** Creates the Pack directory of a project, or updates its project files and keeps what was filled in. */
export async function buildPack(input: {
  readonly projectId: string;
  readonly id: string;
  readonly directory?: string;
  readonly only?: readonly string[];
}, signal: AbortSignal): Promise<PackDraft & Pick<BuildPackResult, "created" | "warnings">> {
  return readableDraft(await postHost<PackDraft & Pick<BuildPackResult, "created" | "warnings">>("/api/packs/build", input, { signal }));
}

/** Downloads a published Pack of this account as a Pack directory and restores its external listing draft. */
export async function checkoutPack(packId: string, signal: AbortSignal): Promise<PackDraft> {
  return readableDraft(await postHost<PackDraft>("/api/packs/checkout", { packId }, { signal }));
}

/** Saves what the form can change. The Host writes the finished video and its cover into the listing itself. */
export function savePackDraft({ directory, manifest, listing, contents }: PackDraft): Promise<StoredPackDraft> {
  return postHost("/api/packs/draft", {
    directory,
    manifest,
    listing: { category: listing.category, tags: listing.tags, ...(contents.hasTimeline ? {} : { cover: listing.cover }) },
  }, { method: "PUT" });
}

/** Exports the finished video of a project and takes the cover from it. */
export async function renderPackShowcase(projectId: string, directory: string, signal: AbortSignal): Promise<PackDraft> {
  return readableDraft(await postHost<PackDraft>("/api/packs/showcase", { projectId, directory }, { signal }));
}

export async function uploadDraftMedia(directory: string, name: string, file: Blob): Promise<string> {
  const query = new URLSearchParams({ directory, name });
  return (await uploadFile<{ readonly path: string }>(`/api/packs/draft/media?${query}`, file)).path;
}

export function deleteDraftMedia(directory: string, path: string): Promise<void> {
  return fetchJson(`/api/packs/draft/media?${new URLSearchParams({ directory, path })}`, { method: "DELETE" });
}

export function draftFileUrl(directory: string, path: string, version: number): string {
  return `/api/packs/draft/file?${new URLSearchParams({ directory, path, v: String(version) })}`;
}

/** Checks, uploads the pure Pack archive and listing media, and hands in the submission. */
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
