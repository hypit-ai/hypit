import type {
  PackValidation,
  CommunityMe,
  CommunityPackDetail,
  CommunitySubmission,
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

/*
 * Requests to the local Host for the community windows. HypiHub's community API is reached through
 * `/api/community/*`, where the Host adds the login. The formats are in docs/design/community/API.md of hypihub.
 */

export type { CommunityMe };

export type CommunityPack = CommunityPackDetail;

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

export function validatePack(source: string, signal: AbortSignal): Promise<PackValidation> {
  return postHost("/api/packs/validate", { source }, { signal });
}

export function submitPack(source: string, expectedSha256: string, packId: string | undefined, signal: AbortSignal): Promise<PackSubmissionResult> {
  return postHost(packId ? "/api/packs/update" : "/api/packs/submit", { source, expectedSha256, packId }, { signal });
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
