import { ApplicationApiError, isPackAuthError } from "../api.js";
import type { CommunityMessageKey, CommunityT } from "./i18n.js";

const messages: Readonly<Record<string, CommunityMessageKey>> = {
  hypit_login_required: "error.signIn",
  handle_reserved: "error.handleReserved",
  handle_taken: "error.handleTaken",
  handle_locked: "error.handleLocked",
  blocked: "error.blocked",
  pack_id_forbidden: "error.packIdForbidden",
  publish_restricted_forbidden: "error.restrictedForbidden",
  submissions_closed: "error.submissionsClosed",
  submission_in_progress: "error.submissionInProgress",
  rate_limited: "error.rateLimited",
  not_found: "error.notFound",
  content_taken_down: "error.takenDown",
  grant_unavailable: "error.unavailable",
  download_forbidden: "error.unavailable",
  download_interrupted: "error.unavailable",
  community_unavailable: "error.unavailable",
  community_disabled: "error.unavailable",
  community_unreachable: "error.unavailable",
  code_not_found: "error.codeNotFound",
  code_expired: "error.codeExpired",
  code_disabled: "error.codeDisabled",
  code_used_up: "error.codeUsedUp",
  grant_revoked: "error.grantRevoked",
};

export function errorCode(error: unknown): string | undefined {
  return error instanceof ApplicationApiError ? error.code : undefined;
}

/** Known community errors in the interface language, others as the server worded them. */
export function errorText(error: unknown, t: CommunityT): string {
  if (isPackAuthError(error)) return t("error.signIn");
  const code = errorCode(error);
  const key = code === undefined ? undefined : messages[code];
  if (key !== undefined) return t(key);
  return error instanceof Error ? error.message : String(error);
}
