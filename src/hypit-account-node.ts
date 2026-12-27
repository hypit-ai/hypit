import { randomUUID } from "node:crypto";
import type {
  ApplicationAccountAvatar,
  ApplicationAccountBalance,
  ApplicationAccountController,
  ApplicationAccountPendingLogin,
  ApplicationAccountProfile,
  ApplicationAccountProjection,
  ApplicationAccountStatus,
} from "@hypit/application";
import { HypitError } from "@hypit/project";
import {
  fetchWithHypiHubCredential,
  HypiHubClient,
  type HypiHubOAuthConnection,
  type HypiHubOAuthStatus,
} from "@hypit/provider-hypihub";
import { beginNodeHypiHubAuthorization, type NodeHypiHubAuthorization } from "./hypihub-auth-node.js";
import type { ManagedHypiHubCredentialSource } from "./hypihub-managed-credential.js";

function mapAccountStatus(status: HypiHubOAuthStatus["status"]): ApplicationAccountStatus {
  switch (status) {
    case "connected": return "signed-in";
    case "needs-refresh": return "needs-refresh";
    case "reconnect": return "reconnect";
    default: return "signed-out";
  }
}

export type CreateNodeHypitAccountControllerOptions = {
  readonly fetch?: typeof globalThis.fetch;
  readonly onChanged?: () => void;
};

/**
 * System-level Hypit Account controller owned by ApplicationHost.
 * Manages OAuth 2.0 + PKCE sign-in, profile & credit balance projection, and sign-out.
 * Execution environments reuse the same credential source rather than owning separate system logins.
 */
export function createNodeHypitAccountController(
  connection: HypiHubOAuthConnection,
  options: CreateNodeHypitAccountControllerOptions = {},
): ApplicationAccountController {
  const client = new HypiHubClient({
    id: "hypit-account",
    credential: connection,
    baseUrl: connection.origin,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    requestTimeoutMs: 12_000,
  });

  const listeners = new Set<() => void>();
  let closed = false;
  let starting = false;
  let activeAttempt: {
    readonly id: string;
    readonly transport: NodeHypiHubAuthorization;
    readonly pending: ApplicationAccountPendingLogin;
    cancelled?: boolean;
  } | undefined;
  let lastError: string | undefined;

  let current: ApplicationAccountProjection = {
    mode: "oauth",
    status: "signed-out",
    origin: connection.origin,
  };
  let cachedProfile: ApplicationAccountProfile | undefined;
  let cachedBalance: ApplicationAccountBalance | undefined;
  let cachedAvatar: { readonly url: string; readonly avatar: ApplicationAccountAvatar; readonly fetchedAt: number } | undefined;
  let lastAccessToken: string | undefined;
  let lastMetadataFetchAt = 0;
  let refreshing: Promise<ApplicationAccountProjection> | undefined;
  const fetcher = options.fetch ?? globalThis.fetch;

  function emit(): void {
    options.onChanged?.();
    for (const listener of listeners) {
      try { listener(); } catch { /* Listener errors cannot veto account updates. */ }
    }
  }

  function buildProjection(
    status: ApplicationAccountStatus,
    expiresAt?: number,
  ): ApplicationAccountProjection {
    const signedIn = status === "signed-in" || status === "needs-refresh";
    return {
      mode: "oauth",
      status,
      origin: connection.origin,
      ...(signedIn && cachedProfile !== undefined ? { profile: cachedProfile } : {}),
      ...(signedIn && cachedBalance !== undefined ? { balance: cachedBalance } : {}),
      ...(signedIn && expiresAt !== undefined ? { expiresAt } : {}),
      ...(activeAttempt !== undefined ? { pendingLogin: activeAttempt.pending } : {}),
      ...(!signedIn && activeAttempt === undefined && lastError !== undefined ? { lastError } : {}),
    };
  }

  function projectionSignature(value: ApplicationAccountProjection): string {
    return JSON.stringify({
      ...value,
      ...(value.balance === undefined
        ? {}
        : {
            balance: {
              ...(value.balance.credits === undefined ? {} : { credits: value.balance.credits }),
              ...(value.balance.usd === undefined ? {} : { usd: value.balance.usd }),
            },
          }),
    });
  }

  function updateProjection(next: ApplicationAccountProjection): ApplicationAccountProjection {
    const changed = projectionSignature(current) !== projectionSignature(next);
    current = next;
    if (changed) emit();
    return current;
  }

  async function refreshMetadata(force: boolean, signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    if (!force && cachedProfile !== undefined && now - lastMetadataFetchAt < 30_000) return;
    const requestSignal = signal ?? AbortSignal.timeout(5_000);
    const [profileResult, balanceResult] = await Promise.allSettled([
      client.profile(requestSignal),
      client.balance(requestSignal),
    ]);
    if (profileResult.status === "fulfilled") cachedProfile = profileResult.value;
    if (balanceResult.status === "fulfilled") cachedBalance = balanceResult.value;
    if (profileResult.status === "fulfilled" || balanceResult.status === "fulfilled") {
      lastMetadataFetchAt = Date.now();
    }
  }

  async function refresh(signal?: AbortSignal, forceMetadata = false): Promise<ApplicationAccountProjection> {
    if (closed) return current;
    const task = refreshing ??= (async () => {
      let oauthStatus: HypiHubOAuthStatus;
      try {
        oauthStatus = await connection.status();
      } catch {
        return updateProjection(buildProjection("signed-out"));
      }
      const mapped = mapAccountStatus(oauthStatus.status);
      if (mapped === "signed-out" || mapped === "reconnect") {
        lastAccessToken = undefined;
        cachedProfile = undefined;
        cachedBalance = undefined;
        cachedAvatar = undefined;
        lastMetadataFetchAt = 0;
        return updateProjection(buildProjection(mapped));
      }
      if (mapped === "needs-refresh") {
        // Proactively rotate access token via refresh token when nearing expiry.
        await connection.accessToken().catch(() => undefined);
        oauthStatus = await connection.status().catch(() => oauthStatus);
      }
      const nextStatus = mapAccountStatus(oauthStatus.status);
      if (nextStatus === "signed-in" || nextStatus === "needs-refresh") {
        const access = await connection.inspectAccess().catch(() => undefined);
        const currentToken = access?.status === "connected" ? access.token : undefined;
        const tokenChanged = currentToken !== lastAccessToken;
        if (tokenChanged) {
          lastAccessToken = currentToken;
          cachedProfile = undefined;
          cachedBalance = undefined;
          cachedAvatar = undefined;
          lastMetadataFetchAt = 0;
        }
        lastError = undefined;
        await refreshMetadata(forceMetadata || tokenChanged, signal).catch(() => undefined);
      }
      return updateProjection(buildProjection(
        nextStatus,
        "expiresAt" in oauthStatus ? oauthStatus.expiresAt : undefined,
      ));
    })();
    try {
      return await task;
    } finally {
      if (refreshing === task) refreshing = undefined;
    }
  }

  return {
    observe: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: (signal, refreshOptions) => refresh(signal, refreshOptions?.force === true),
    async fetchAvatar(signal) {
      if (closed) return undefined;
      if (cachedProfile === undefined) await refresh(signal, false).catch(() => undefined);
      const rawUrl = cachedProfile?.avatarUrl;
      if (!rawUrl) return undefined;
      let target: URL;
      try {
        target = new URL(rawUrl, connection.origin);
      } catch {
        return undefined;
      }
      if (target.protocol !== "https:" && !(target.protocol === "http:" && ["127.0.0.1", "localhost"].includes(target.hostname))) {
        return undefined;
      }
      const staleAvatar = cachedAvatar !== undefined && cachedAvatar.url === target.href ? cachedAvatar.avatar : undefined;
      if (staleAvatar !== undefined && Date.now() - cachedAvatar!.fetchedAt < 60 * 60_000) {
        return staleAvatar;
      }
      const reqSignal = signal ?? AbortSignal.timeout(8_000);
      let response = await fetcher(target.href, { signal: reqSignal }).catch(() => undefined);
      if ((response === undefined || response.status === 401 || response.status === 403) && target.origin === connection.origin) {
        response = await fetchWithHypiHubCredential(fetcher, connection, target.href, { signal: reqSignal }).catch(() => undefined);
      }
      if (response === undefined || !response.ok) return staleAvatar;
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "image/jpeg";
      if (!contentType.startsWith("image/")) return staleAvatar;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > 5 * 1024 * 1024) return staleAvatar;
      const avatar: ApplicationAccountAvatar = { bytes, contentType };
      cachedAvatar = { url: target.href, avatar, fetchedAt: Date.now() };
      return avatar;
    },
    async beginLogin(loginOptions) {
      if (closed) throw new Error("Hypit account controller is closed.");
      if (starting) throw new Error("Sign-in is already starting.");
      starting = true;
      try {
        try {
          const oauthStatus = await connection.status();
          if (oauthStatus.status === "reconnect") {
            await connection.disconnect().catch(() => undefined);
          }
        } catch {
          // Corrupted or unreadable local credential slot: wipe it before starting a fresh login.
          await connection.disconnect().catch(() => undefined);
        }
        if (activeAttempt !== undefined) {
          activeAttempt.cancelled = true;
          activeAttempt.transport.cancel();
          activeAttempt = undefined;
        }
        lastError = undefined;
        const transport = await beginNodeHypiHubAuthorization(connection, {
          ...(loginOptions?.manual === true ? { manual: true } : {}),
        });
        if (closed) {
          transport.cancel();
          throw new Error("Hypit account controller is closing.");
        }
        const id = randomUUID();
        const pending: ApplicationAccountPendingLogin = {
          id,
          authorizationUrl: transport.authorizationUrl,
          expiresAt: transport.expiresAt,
        };
        const entry: {
          readonly id: string;
          readonly transport: NodeHypiHubAuthorization;
          readonly pending: ApplicationAccountPendingLogin;
          cancelled?: boolean;
        } = { id, transport, pending };
        activeAttempt = entry;
        updateProjection(buildProjection(current.status, current.expiresAt));
        void transport.result.then(
          async () => {
            if (activeAttempt === entry) activeAttempt = undefined;
            lastError = undefined;
            cachedProfile = undefined;
            cachedBalance = undefined;
            lastMetadataFetchAt = 0;
            await refresh(undefined, true);
          },
          (error) => {
            if (activeAttempt === entry) {
              activeAttempt = undefined;
              if (!entry.cancelled) {
                const message = error instanceof Error ? error.message : String(error);
                lastError = message;
                console.error(`[hypit-account] Sign-in callback failed: ${message}`);
              }
              updateProjection(buildProjection(current.status, current.expiresAt));
            }
          },
        );
        return pending;
      } finally {
        starting = false;
      }
    },
    async completeLogin(id, codeWithState) {
      if (activeAttempt === undefined || activeAttempt.id !== id) {
        throw new Error("No matching pending Hypit sign-in attempt.");
      }
      lastError = undefined;
      await activeAttempt.transport.submit(codeWithState);
      activeAttempt = undefined;
      cachedProfile = undefined;
      cachedBalance = undefined;
      lastMetadataFetchAt = 0;
      return await refresh(undefined, true);
    },
    cancelLogin(id) {
      if (activeAttempt === undefined) return;
      if (id !== undefined && activeAttempt.id !== id) return;
      const entry = activeAttempt;
      entry.cancelled = true;
      activeAttempt = undefined;
      lastError = undefined;
      entry.transport.cancel();
      updateProjection(buildProjection(current.status, current.expiresAt));
    },
    async logout() {
      if (activeAttempt !== undefined) {
        activeAttempt.cancelled = true;
        activeAttempt.transport.cancel();
        activeAttempt = undefined;
      }
      lastError = undefined;
      await connection.disconnect();
      cachedProfile = undefined;
      cachedBalance = undefined;
      cachedAvatar = undefined;
      lastMetadataFetchAt = 0;
      return updateProjection(buildProjection("signed-out"));
    },
    close() {
      closed = true;
      if (activeAttempt !== undefined) {
        activeAttempt.transport.cancel();
        activeAttempt = undefined;
      }
      listeners.clear();
    },
  };
}

/**
 * Host-managed Hypit Account controller (`mode: "managed"`), backed by the exact same
 * `ManagedHypiHubCredentialSource` instance used by embedded Execution (`HYPIT_CREDENTIAL_FILE`).
 * Never touches local OAuth stores and rejects interactive login/logout mutations with `409 managed-account`.
 */
export function createManagedHypitAccountController(
  source: ManagedHypiHubCredentialSource,
  options: CreateNodeHypitAccountControllerOptions = {},
): ApplicationAccountController {
  const fetcher = options.fetch ?? globalThis.fetch;
  const listeners = new Set<() => void>();
  let closed = false;
  let cachedProfile: ApplicationAccountProfile | undefined;
  let cachedBalance: ApplicationAccountBalance | undefined;
  let cachedAvatar: { readonly url: string; readonly avatar: ApplicationAccountAvatar; readonly fetchedAt: number } | undefined;
  let lastAccessToken: string | undefined;
  let lastOrigin = source.origin;
  let lastMetadataFetchAt = 0;
  let refreshing: Promise<ApplicationAccountProjection> | undefined;

  let client = new HypiHubClient({
    id: "hypit-account-managed",
    credential: source,
    baseUrl: source.origin,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    requestTimeoutMs: 12_000,
  });

  function ensureClientOrigin(): HypiHubClient {
    if (source.origin !== lastOrigin) {
      lastOrigin = source.origin;
      client = new HypiHubClient({
        id: "hypit-account-managed",
        credential: source,
        baseUrl: source.origin,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        requestTimeoutMs: 12_000,
      });
    }
    return client;
  }

  let current: ApplicationAccountProjection = {
    mode: "managed",
    status: "signed-out",
    origin: source.origin,
  };

  function emit(): void {
    options.onChanged?.();
    for (const listener of listeners) {
      try { listener(); } catch { /* Listener errors cannot veto account updates. */ }
    }
  }

  function buildProjection(status: ApplicationAccountStatus): ApplicationAccountProjection {
    const signedIn = status === "signed-in";
    return {
      mode: "managed",
      status,
      origin: source.origin,
      ...(signedIn && cachedProfile !== undefined ? { profile: cachedProfile } : {}),
      ...(signedIn && cachedBalance !== undefined ? { balance: cachedBalance } : {}),
    };
  }

  function projectionSignature(value: ApplicationAccountProjection): string {
    return JSON.stringify({
      ...value,
      ...(value.balance === undefined
        ? {}
        : {
            balance: {
              ...(value.balance.credits === undefined ? {} : { credits: value.balance.credits }),
              ...(value.balance.usd === undefined ? {} : { usd: value.balance.usd }),
            },
          }),
    });
  }

  function updateProjection(next: ApplicationAccountProjection): ApplicationAccountProjection {
    const changed = projectionSignature(current) !== projectionSignature(next);
    current = next;
    if (changed) emit();
    return current;
  }

  async function refreshMetadata(force: boolean, signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    if (!force && lastMetadataFetchAt > 0 && now - lastMetadataFetchAt < 30_000) return;
    const requestSignal = signal ?? AbortSignal.timeout(5_000);
    const activeClient = ensureClientOrigin();
    const [profileResult, balanceResult] = await Promise.allSettled([
      activeClient.profile(requestSignal),
      activeClient.balance(requestSignal),
    ]);
    if (profileResult.status === "fulfilled") cachedProfile = profileResult.value;
    if (balanceResult.status === "fulfilled") cachedBalance = balanceResult.value;
    if (profileResult.status === "fulfilled" || balanceResult.status === "fulfilled") {
      lastMetadataFetchAt = Date.now();
    }
  }

  async function refresh(signal?: AbortSignal, forceMetadata = false): Promise<ApplicationAccountProjection> {
    if (closed) return current;
    const task = refreshing ??= (async () => {
      const snapshot = await source.readSnapshot(forceMetadata);
      if (snapshot === undefined) {
        lastAccessToken = undefined;
        cachedProfile = undefined;
        cachedBalance = undefined;
        cachedAvatar = undefined;
        lastMetadataFetchAt = 0;
        return updateProjection(buildProjection("signed-out"));
      }
      const tokenChanged = snapshot.apiKey !== lastAccessToken || source.origin !== lastOrigin;
      if (tokenChanged) {
        lastAccessToken = snapshot.apiKey;
        cachedProfile = undefined;
        cachedBalance = undefined;
        cachedAvatar = undefined;
        lastMetadataFetchAt = 0;
      }
      if (snapshot.account !== undefined && cachedProfile === undefined) {
        cachedProfile = {
          id: snapshot.account.id,
          name: snapshot.account.name ?? snapshot.account.email ?? snapshot.account.id,
          ...(snapshot.account.email === undefined ? {} : { email: snapshot.account.email }),
        };
      }
      await refreshMetadata(forceMetadata || tokenChanged, signal).catch(() => undefined);
      return updateProjection(buildProjection("signed-in"));
    })();
    try {
      return await task;
    } finally {
      if (refreshing === task) refreshing = undefined;
    }
  }

  const managedError = () => new HypitError(
    "conflict",
    "managed-account",
    "Account credentials are managed by the external host.",
  );

  return {
    observe: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: (signal, refreshOptions) => refresh(signal, refreshOptions?.force === true),
    async fetchAvatar(signal) {
      if (closed) return undefined;
      if (cachedProfile === undefined) await refresh(signal, false).catch(() => undefined);
      const rawUrl = cachedProfile?.avatarUrl;
      if (!rawUrl) return undefined;
      let target: URL;
      try {
        target = new URL(rawUrl, source.origin);
      } catch {
        return undefined;
      }
      if (target.protocol !== "https:" && !(target.protocol === "http:" && ["127.0.0.1", "localhost"].includes(target.hostname))) {
        return undefined;
      }
      const staleAvatar = cachedAvatar !== undefined && cachedAvatar.url === target.href ? cachedAvatar.avatar : undefined;
      if (staleAvatar !== undefined && Date.now() - cachedAvatar!.fetchedAt < 60 * 60_000) {
        return staleAvatar;
      }
      const reqSignal = signal ?? AbortSignal.timeout(8_000);
      let response = await fetcher(target.href, { signal: reqSignal }).catch(() => undefined);
      if ((response === undefined || response.status === 401 || response.status === 403) && target.origin === source.origin) {
        response = await fetchWithHypiHubCredential(fetcher, source, target.href, { signal: reqSignal }).catch(() => undefined);
      }
      if (response === undefined || !response.ok) return staleAvatar;
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "image/jpeg";
      if (!contentType.startsWith("image/")) return staleAvatar;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > 5 * 1024 * 1024) return staleAvatar;
      const avatar: ApplicationAccountAvatar = { bytes, contentType };
      cachedAvatar = { url: target.href, avatar, fetchedAt: Date.now() };
      return avatar;
    },
    async beginLogin() {
      throw managedError();
    },
    async completeLogin() {
      throw managedError();
    },
    cancelLogin() {},
    async logout() {
      throw managedError();
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}
