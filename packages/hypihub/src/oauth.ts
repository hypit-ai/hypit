import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hypiHubBaseUrl, type HypiHubCredentialSource } from "./authentication.js";

export const DEFAULT_HYPIHUB_CLIENT_ID = "hyc_abd9210c5dd28c77ebe90a7b";
const CLIENT_ID = DEFAULT_HYPIHUB_CLIENT_ID;
// HypiHub's inference scope implies the modality scopes and user:jobs.
const SCOPES = ["user:profile", "user:credits", "user:inference", "user:subscription"];
const REFRESH_SKEW_MS = 60_000;

export type HypiHubOAuthRecord = {
  readonly origin: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly refreshExpiresAt?: number;
  readonly rotationPending?: true;
  /** Identifies one sign-in. Token rotation keeps it. */
  readonly grantId?: string;
};

/** One credential slot. The lock covers read, remote rotation and durable replacement. */
export type HypiHubOAuthStore = {
  read(): Promise<HypiHubOAuthRecord | undefined>;
  write(value: HypiHubOAuthRecord): Promise<void>;
  remove(): Promise<void>;
  withLock<T>(operation: () => Promise<T>): Promise<T>;
};

export type HypiHubOAuthStatus =
  | { readonly status: "disconnected" }
  | { readonly status: "connected" | "needs-refresh" | "reconnect"; readonly expiresAt: number;
      readonly refreshExpiresAt?: number };

export type HypiHubOAuthAttempt = {
  readonly authorizationUrl: string;
  readonly callbackOrigin: string;
  readonly expiresAt: number;
  acceptsState(state: string | null): boolean;
  complete(result: { readonly state: string; readonly code?: string; readonly error?: string }, signal?: AbortSignal): Promise<HypiHubOAuthStatus>;
  cancel(): void;
  /** Aborted when this attempt is cancelled or replaced by a newer one. */
  readonly signal: AbortSignal;
};

/** A sign-in, sign-out, account switch or lost grant. Token rotation is not a grant change. */
export type HypiHubGrantChange = {
  /** The grant that was usable before this change no longer is. */
  readonly ended: boolean;
  /** A usable grant exists after this change. */
  readonly active: boolean;
};

/**
 * The process-wide owner of one credential slot. It keeps the current record in memory and rotates it;
 * share one connection between every consumer in a process.
 */
export type HypiHubOAuthConnection = HypiHubCredentialSource & {
  inspectAccess: NonNullable<HypiHubCredentialSource["inspectAccess"]>;
  /** Start a sign-in, replacing one that is still waiting for its callback. */
  beginAuthorization(options?: { readonly callbackPort?: number; readonly timeoutMs?: number }): HypiHubOAuthAttempt;
  /** Read the credential slot again, picking up changes made by other processes. */
  status(): Promise<HypiHubOAuthStatus>;
  disconnect(): Promise<void>;
  subscribe(listener: (change: HypiHubGrantChange) => void): () => void;
};

export class HypiHubOAuthError extends Error {
  constructor(readonly code: "hypihub-authorization-required" | "hypihub-authorization-cancelled" | "hypihub-oauth-unavailable" | "hypihub-oauth-rejected",
    message: string) { super(message); }
}

function reconnect(): HypiHubOAuthError {
  return new HypiHubOAuthError("hypihub-authorization-required", "Connect the HypiHub account again to continue.");
}

function duration(value: number, subject: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new Error(`Invalid HypiHub ${subject}.`);
  }
  return value;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function token(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~+/-]+=*$/u.test(value);
}

function fields(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid HypiHub OAuth record.");
  }
  return value as Record<string, unknown>;
}

export function readHypiHubOAuthRecord(value: unknown): HypiHubOAuthRecord {
  const { origin, accessToken, refreshToken, expiresAt, refreshExpiresAt, rotationPending, grantId } = fields(value);
  if (typeof origin !== "string" || hypiHubBaseUrl(origin).origin !== origin || !token(accessToken) || !token(refreshToken)
    || !timestamp(expiresAt) || (refreshExpiresAt !== undefined && !timestamp(refreshExpiresAt))
    || (rotationPending !== undefined && rotationPending !== true)
    || (grantId !== undefined && (typeof grantId !== "string" || grantId.length === 0))) {
    throw new Error("Invalid HypiHub OAuth record.");
  }
  return { origin, accessToken, refreshToken, expiresAt,
    ...(refreshExpiresAt === undefined ? {} : { refreshExpiresAt }),
    ...(rotationPending === undefined ? {} : { rotationPending }),
    ...(grantId === undefined ? {} : { grantId }) };
}

export function createHypiHubOAuthConnection(options: {
  readonly id: string;
  readonly store: HypiHubOAuthStore;
  readonly baseUrl?: string;
  readonly clientId?: string;
  readonly scopes?: readonly string[];
  readonly fetch?: typeof globalThis.fetch;
  readonly requestTimeoutMs?: number;
}): HypiHubOAuthConnection {
  const origin = hypiHubBaseUrl(options.baseUrl).origin;
  const redirectUri = new URL("/oauth/callback", origin).href;
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeout = duration(options.requestTimeoutMs ?? 30_000, "OAuth request timeout");
  const { store, clientId = CLIENT_ID, scopes = SCOPES } = options;
  let active: { readonly attempt: HypiHubOAuthAttempt; readonly abort: AbortController } | undefined;
  let refreshing: Promise<string> | undefined;
  let cached: HypiHubOAuthRecord | undefined;
  let grant: { readonly id?: string } | undefined;
  let observed = false;
  // Counts local writes, so a slot read that overlaps one cannot restore the older record.
  let writes = 0;
  const listeners = new Set<(change: HypiHubGrantChange) => void>();

  function observe(record: HypiHubOAuthRecord | undefined, signedIn = false) {
    cached = record;
    const previous = grant;
    const usable = record !== undefined && status(record).status !== "reconnect";
    grant = usable ? (record.grantId === undefined ? {} : { id: record.grantId }) : undefined;
    const first = !observed;
    observed = true;
    if (first && !signedIn) return;
    // A record saved before grant ids existed gains one on rotation and still belongs to the same sign-in.
    const same = previous !== undefined && grant !== undefined && !signedIn
      && (previous.id === undefined || grant.id === undefined || previous.id === grant.id);
    if (same || (previous === undefined && grant === undefined)) return;
    const change = { ended: previous !== undefined, active: usable };
    for (const listener of [...listeners]) {
      try { listener(change); } catch { /* Listeners cannot veto a credential change. */ }
    }
  }

  async function write(record: HypiHubOAuthRecord) {
    writes++;
    try { await store.write(record); }
    finally { writes++; }
  }

  async function remove() {
    writes++;
    try { await store.remove(); }
    finally { writes++; }
  }

  function cancelActive() {
    const current = active;
    active = undefined;
    current?.abort.abort();
  }

  async function read() {
    const stored = await store.read();
    if (stored === undefined) return undefined;
    const record = readHypiHubOAuthRecord(stored);
    if (record.origin !== origin) throw new Error("The OAuth credential belongs to a different HypiHub origin.");
    return record;
  }

  /** Read inside the slot lock, where the stored record is authoritative. */
  async function readLocked() {
    const record = await read();
    observe(record);
    return record;
  }

  async function load() {
    const started = writes;
    const stored = await read();
    let record = stored;
    if (stored?.rotationPending) {
      // Another process may be rotating right now. Holding the lock proves that nobody is.
      try { record = await store.withLock(read); }
      catch {
        if (started !== writes) return cached;
        const { rotationPending: _, ...rotating } = stored;
        return rotating;
      }
    }
    if (started !== writes) return cached;
    observe(record);
    return record;
  }

  function status(record: HypiHubOAuthRecord): HypiHubOAuthStatus {
    const now = Date.now();
    return {
      status: record.rotationPending || (record.refreshExpiresAt ?? Infinity) <= now ? "reconnect"
        : record.expiresAt <= now + REFRESH_SKEW_MS ? "needs-refresh" : "connected",
      expiresAt: record.expiresAt,
      ...(record.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: record.refreshExpiresAt }),
    };
  }

  async function post(path: string, input: Record<string, string>, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(timeout);
    const requestSignal = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
    try {
      return await fetcher(new URL(path, origin), {
        method: "POST", body: new URLSearchParams({ client_id: clientId, ...input }),
        redirect: "error", signal: requestSignal,
      });
    } catch {
      signal?.throwIfAborted();
      throw new HypiHubOAuthError("hypihub-oauth-unavailable", "Could not reach the Hypit authorization service.");
    }
  }

  async function exchange(input: Record<string, string>, signal?: AbortSignal) {
    const issuedAfter = Date.now();
    const response = await post("/oauth/token", input, signal);
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => undefined);
      const errorCode = typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : undefined;
      const errorDesc = typeof body === "object" && body !== null && "error_description" in body && typeof body.error_description === "string"
        ? body.error_description
        : undefined;
      if (input.grant_type === "refresh_token" && errorCode === "invalid_grant") throw reconnect();
      const detail = errorDesc ?? errorCode;
      throw new HypiHubOAuthError(
        response.status >= 500 ? "hypihub-oauth-unavailable" : "hypihub-oauth-rejected",
        detail
          ? `Hypit rejected the authorization exchange (HTTP ${response.status}: ${detail}).`
          : `Hypit rejected the authorization exchange (HTTP ${response.status}).`,
      );
    }
    const body = fields(await response.json().catch(() => undefined));
    const { access_token, refresh_token, expires_in, refresh_token_expires_in, token_type, scope } = body;
    if (!token(access_token) || !token(refresh_token) || !timestamp(expires_in)
      || typeof token_type !== "string" || token_type.toLowerCase() !== "bearer") {
      throw new Error("Hypit returned an incomplete OAuth token pair.");
    }
    if (scope !== undefined) {
      const granted = typeof scope === "string" ? scope.split(/\s+/u).filter(Boolean) : [];
      const missing = typeof scope !== "string"
        ? scopes
        : scopes.filter(required => !granted.includes(required));
      if (missing.length > 0) {
        throw new HypiHubOAuthError(
          "hypihub-oauth-rejected",
          `The Hypit grant is missing required permissions (${missing.join(", ")}).`,
        );
      }
    }
    return readHypiHubOAuthRecord({
      origin, accessToken: access_token, refreshToken: refresh_token, expiresAt: issuedAfter + expires_in * 1_000,
      ...(timestamp(refresh_token_expires_in) ? { refreshExpiresAt: issuedAfter + refresh_token_expires_in * 1_000 } : {}),
    });
  }

  return {
    id: options.id,
    origin,
    beginAuthorization({ callbackPort, timeoutMs = 5 * 60_000 } = {}) {
      if (callbackPort !== undefined && (!Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65_535)) {
        throw new Error("Invalid HypiHub OAuth callback port.");
      }
      const expiresAt = Date.now() + duration(timeoutMs, "authorization timeout");
      const verifier = randomBytes(32).toString("base64url");
      const nonce = randomBytes(24).toString("base64url");
      const state = callbackPort === undefined ? nonce : `${nonce}.${callbackPort}`;
      const url = new URL("/oauth/consent", origin);
      url.search = new URLSearchParams({
        response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: scopes.join(" "),
        state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      }).toString();
      let used = false;
      const abort = new AbortController();
      const attempt: HypiHubOAuthAttempt = {
        authorizationUrl: url.href, callbackOrigin: origin, expiresAt, signal: abort.signal,
        acceptsState: value => active?.attempt === attempt && !used && Date.now() < expiresAt && value === state,
        async complete(result, signal) {
          if (!attempt.acceptsState(result.state)) throw new Error("Hypit authorization response does not match an active request.");
          used = true;
          try {
            if (result.error !== undefined) throw new HypiHubOAuthError("hypihub-oauth-rejected", "Hypit authorization was declined.");
            if (!token(result.code)) throw new Error("Hypit authorization response contains no valid code.");
            const code = result.code;
            return await store.withLock(async () => {
              signal?.throwIfAborted();
              let previous: HypiHubOAuthRecord | undefined;
              try {
                previous = await readLocked();
              } catch {
                // Corrupt or mismatched leftover slot must not permanently block fresh authorization.
                await remove().catch(() => undefined);
                previous = undefined;
              }
              const record = { ...await exchange({
                grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier,
              }, signal), grantId: randomUUID() };
              await write(record);
              observe(record, true);
              if (previous !== undefined && previous.refreshToken !== record.refreshToken) {
                await post("/oauth/revoke", { token: previous.refreshToken, token_type_hint: "refresh_token" })
                  .then(res => res.body?.cancel().catch(() => undefined))
                  .catch(() => undefined);
              }
              return status(record);
            });
          } finally {
            if (active?.attempt === attempt) active = undefined;
          }
        },
        cancel() { if (!used && active?.attempt === attempt) cancelActive(); },
      };
      cancelActive();
      active = { attempt, abort };
      return attempt;
    },
    async status() {
      await refreshing?.catch(() => undefined);
      const record = await load();
      return record === undefined ? { status: "disconnected" } : status(record);
    },
    async inspectAccess() {
      const record = cached ?? await load();
      if (record === undefined) return { status: "disconnected" };
      const current = status(record).status;
      return current === "connected" ? { status: current, token: record.accessToken } : { status: current };
    },
    async accessToken(rejectedToken) {
      const usable = (record: HypiHubOAuthRecord) =>
        record.accessToken !== rejectedToken && record.expiresAt > Date.now() + REFRESH_SKEW_MS;
      if (refreshing !== undefined) return await refreshing;
      const record = cached ?? await load();
      if (record === undefined) throw reconnect();
      if (refreshing !== undefined) return await refreshing;
      if (usable(record)) return record.accessToken;
      refreshing = store.withLock(async () => {
        const current = await readLocked();
        if (current === undefined) throw reconnect();
        if (usable(current)) return current.accessToken;
        if (status(current).status === "reconnect") throw reconnect();
        // HypiHub rotates a single-use token. Persist uncertainty before issuing the request
        // so a restart after a lost reply cannot replay the old refresh token.
        const pending = { ...current, rotationPending: true } as const;
        await write(pending);
        try {
          const rotated = {
            ...await exchange({ grant_type: "refresh_token", refresh_token: current.refreshToken }),
            grantId: current.grantId ?? randomUUID(),
          };
          await write(rotated);
          observe(rotated);
          return rotated.accessToken;
        } catch (error) {
          observe(pending);
          throw error;
        }
      });
      try { return await refreshing; }
      finally { refreshing = undefined; }
    },
    async disconnect() {
      cancelActive();
      await store.withLock(async () => {
        let record: HypiHubOAuthRecord | undefined;
        try {
          record = await read();
        } catch {
          // Always allow clearing a corrupted local credential slot.
          await remove();
          observe(undefined);
          return;
        }
        if (record === undefined) { observe(undefined); return; }
        let revokeError: unknown;
        try {
          const response = await post("/oauth/revoke", { token: record.refreshToken, token_type_hint: "refresh_token" });
          await response.body?.cancel().catch(() => undefined);
          // 4xx on revoke means the token is already invalid/expired on the server; still remove locally.
          if (!response.ok && response.status >= 500) {
            revokeError = new HypiHubOAuthError("hypihub-oauth-unavailable", `Could not revoke the Hypit grant (HTTP ${response.status}).`);
          }
        } catch (error) {
          revokeError = error;
        }
        await remove();
        observe(undefined);
        if (revokeError !== undefined && status(record).status !== "reconnect") {
          throw revokeError;
        }
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
