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
  type HypiHubCredentialSource,
  type HypiHubOAuthConnection,
  type HypiHubOAuthStatus,
} from "@hypit/hypihub";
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

type AccountStateResolution = {
  readonly status: ApplicationAccountStatus;
  readonly token?: string;
  readonly expiresAt?: number;
  readonly fallbackProfile?: ApplicationAccountProfile;
  readonly clearError?: boolean;
};

type SharedAccountCoreOptions = {
  readonly mode: "oauth" | "managed";
  readonly credential: HypiHubCredentialSource;
  readonly getOrigin: () => string;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly onChanged?: () => void;
  readonly resolveState: (forceMetadata: boolean) => Promise<AccountStateResolution>;
  readonly getPendingLogin?: () => ApplicationAccountPendingLogin | undefined;
  readonly getLastError?: () => string | undefined;
};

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

function createSharedHypitAccountCore(options: SharedAccountCoreOptions) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const client = new HypiHubClient({
    credential: options.credential,
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    requestTimeoutMs: 12_000,
  });

  const listeners = new Set<() => void>();
  let closed = false;
  let current: ApplicationAccountProjection = {
    mode: options.mode,
    status: "signed-out",
    origin: options.getOrigin(),
  };
  let cachedProfile: ApplicationAccountProfile | undefined;
  let cachedBalance: ApplicationAccountBalance | undefined;
  let cachedAvatar: { readonly url: string; readonly avatar: ApplicationAccountAvatar; readonly fetchedAt: number } | undefined;
  let lastAccessToken: string | undefined;
  let lastOrigin = options.getOrigin();
  let lastMetadataFetchAt = 0;
  let refreshing: Promise<ApplicationAccountProjection> | undefined;

  function emit(): void {
    options.onChanged?.();
    for (const listener of listeners) {
      try { listener(); } catch { /* Listener errors cannot veto account updates. */ }
    }
  }

  function clearMetadataCache(clearToken = false): void {
    if (clearToken) lastAccessToken = undefined;
    cachedProfile = undefined;
    cachedBalance = undefined;
    cachedAvatar = undefined;
    lastMetadataFetchAt = 0;
  }

  function buildProjection(status: ApplicationAccountStatus, expiresAt?: number): ApplicationAccountProjection {
    const signedIn = status === "signed-in" || status === "needs-refresh";
    const pendingLogin = options.getPendingLogin?.();
    const lastError = options.getLastError?.();
    return {
      mode: options.mode,
      status,
      origin: options.getOrigin(),
      ...(signedIn && cachedProfile !== undefined ? { profile: cachedProfile } : {}),
      ...(signedIn && cachedBalance !== undefined ? { balance: cachedBalance } : {}),
      ...(signedIn && expiresAt !== undefined ? { expiresAt } : {}),
      ...(pendingLogin !== undefined ? { pendingLogin } : {}),
      ...(!signedIn && pendingLogin === undefined && lastError !== undefined ? { lastError } : {}),
    };
  }

  function updateProjection(next: ApplicationAccountProjection): ApplicationAccountProjection {
    const changed = projectionSignature(current) !== projectionSignature(next);
    current = next;
    if (changed) emit();
    return current;
  }

  async function refreshMetadata(force: boolean, signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    if (!force && lastMetadataFetchAt > 0 && cachedProfile !== undefined && now - lastMetadataFetchAt < 30_000) return;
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
      const state = await options.resolveState(forceMetadata);
      if (state.status === "signed-out" || state.status === "reconnect") {
        clearMetadataCache(true);
        return updateProjection(buildProjection(state.status));
      }
      const origin = options.getOrigin();
      const tokenChanged = state.token !== lastAccessToken || origin !== lastOrigin;
      if (tokenChanged) {
        lastAccessToken = state.token;
        lastOrigin = origin;
        clearMetadataCache(false);
      }
      if (state.fallbackProfile !== undefined && cachedProfile === undefined) {
        cachedProfile = state.fallbackProfile;
      }
      await refreshMetadata(forceMetadata || tokenChanged, signal).catch(() => undefined);
      return updateProjection(buildProjection(state.status, state.expiresAt));
    })();
    try {
      return await task;
    } finally {
      if (refreshing === task) refreshing = undefined;
    }
  }

  async function fetchAvatar(signal?: AbortSignal): Promise<ApplicationAccountAvatar | undefined> {
    if (closed) return undefined;
    if (cachedProfile === undefined) await refresh(signal, false).catch(() => undefined);
    const rawUrl = cachedProfile?.avatarUrl;
    if (!rawUrl) return undefined;
    const origin = options.getOrigin();
    let target: URL;
    try {
      target = new URL(rawUrl, origin);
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
    if ((response === undefined || response.status === 401 || response.status === 403) && target.origin === origin) {
      response = await fetchWithHypiHubCredential(fetcher, options.credential, target.href, { signal: reqSignal }).catch(() => undefined);
    }
    if (response === undefined || !response.ok) return staleAvatar;
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "image/jpeg";
    if (!contentType.startsWith("image/")) return staleAvatar;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 5 * 1024 * 1024) return staleAvatar;
    const avatar: ApplicationAccountAvatar = { bytes, contentType };
    cachedAvatar = { url: target.href, avatar, fetchedAt: Date.now() };
    return avatar;
  }

  return {
    isClosed: () => closed,
    observe: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    fetchAvatar,
    clearMetadataCache,
    syncProjection(status = current.status, expiresAt = current.expiresAt) {
      return updateProjection(buildProjection(status, expiresAt));
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}

/**
 * System-level Hypit Account controller owned by ApplicationHost.
 * Manages OAuth 2.0 + PKCE sign-in, profile & credit balance projection, and sign-out.
 * Embedded Execution and Pack content grants share the same credential source.
 */
export function createNodeHypitAccountController(
  connection: HypiHubOAuthConnection,
  options: CreateNodeHypitAccountControllerOptions = {},
): ApplicationAccountController {
  let starting = false;
  let activeAttempt: {
    readonly id: string;
    readonly transport: NodeHypiHubAuthorization;
    readonly pending: ApplicationAccountPendingLogin;
    cancelled?: boolean;
  } | undefined;
  let lastError: string | undefined;

  const core = createSharedHypitAccountCore({
    mode: "oauth",
    credential: connection,
    getOrigin: () => connection.origin,
    baseUrl: connection.origin,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.onChanged === undefined ? {} : { onChanged: options.onChanged }),
    getPendingLogin: () => activeAttempt?.pending,
    getLastError: () => lastError,
    async resolveState() {
      let oauthStatus: HypiHubOAuthStatus;
      try {
        oauthStatus = await connection.status();
      } catch {
        return { status: "signed-out" };
      }
      const mapped = mapAccountStatus(oauthStatus.status);
      if (mapped === "signed-out" || mapped === "reconnect") {
        return { status: mapped };
      }
      if (mapped === "needs-refresh") {
        // Proactively rotate access token via refresh token when nearing expiry.
        await connection.accessToken().catch(() => undefined);
        oauthStatus = await connection.status().catch(() => oauthStatus);
      }
      const nextStatus = mapAccountStatus(oauthStatus.status);
      if (nextStatus === "signed-out" || nextStatus === "reconnect") {
        return { status: nextStatus };
      }
      const access = await connection.inspectAccess().catch(() => undefined);
      const token = access?.status === "connected" ? access.token : undefined;
      lastError = undefined;
      return {
        status: nextStatus,
        ...(token === undefined ? {} : { token }),
        ...("expiresAt" in oauthStatus ? { expiresAt: oauthStatus.expiresAt } : {}),
      };
    },
  });

  return {
    observe: core.observe,
    subscribe: core.subscribe,
    refresh: (signal, refreshOptions) => core.refresh(signal, refreshOptions?.force === true),
    fetchAvatar: core.fetchAvatar,
    async beginLogin(loginOptions) {
      if (core.isClosed()) throw new Error("Hypit account controller is closed.");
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
        if (core.isClosed()) {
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
        core.syncProjection();
        void transport.result.then(
          async () => {
            if (activeAttempt === entry) activeAttempt = undefined;
            lastError = undefined;
            core.clearMetadataCache(false);
            await core.refresh(undefined, true);
          },
          (error) => {
            if (activeAttempt === entry) {
              activeAttempt = undefined;
              if (!entry.cancelled) {
                const message = error instanceof Error ? error.message : String(error);
                lastError = message;
                console.error(`[hypit-account] Sign-in callback failed: ${message}`);
              }
              core.syncProjection();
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
      core.clearMetadataCache(false);
      return await core.refresh(undefined, true);
    },
    cancelLogin(id) {
      if (activeAttempt === undefined) return;
      if (id !== undefined && activeAttempt.id !== id) return;
      const entry = activeAttempt;
      entry.cancelled = true;
      activeAttempt = undefined;
      lastError = undefined;
      entry.transport.cancel();
      core.syncProjection();
    },
    async logout() {
      if (activeAttempt !== undefined) {
        activeAttempt.cancelled = true;
        activeAttempt.transport.cancel();
        activeAttempt = undefined;
      }
      lastError = undefined;
      await connection.disconnect();
      core.clearMetadataCache(true);
      return core.syncProjection("signed-out", undefined);
    },
    close() {
      if (activeAttempt !== undefined) {
        activeAttempt.transport.cancel();
        activeAttempt = undefined;
      }
      core.close();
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
  const core = createSharedHypitAccountCore({
    mode: "managed",
    credential: source,
    getOrigin: () => source.origin,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.onChanged === undefined ? {} : { onChanged: options.onChanged }),
    async resolveState(forceMetadata) {
      const snapshot = await source.readSnapshot(forceMetadata);
      if (snapshot === undefined) return { status: "signed-out" };
      const fallbackProfile: ApplicationAccountProfile | undefined = snapshot.account === undefined
        ? undefined
        : {
            id: snapshot.account.id,
            name: snapshot.account.name ?? snapshot.account.email ?? snapshot.account.id,
            ...(snapshot.account.email === undefined ? {} : { email: snapshot.account.email }),
          };
      return {
        status: "signed-in",
        token: snapshot.apiKey,
        ...(fallbackProfile === undefined ? {} : { fallbackProfile }),
      };
    },
  });

  const unsubscribeSource = source.subscribe(() => {
    if (core.isClosed()) return;
    void core.refresh(undefined, true).catch(() => undefined);
  });

  const managedError = () => new HypitError(
    "conflict",
    "managed-account",
    "Account credentials are managed by the external host.",
  );

  return {
    observe: core.observe,
    subscribe: core.subscribe,
    refresh: (signal, refreshOptions) => core.refresh(signal, refreshOptions?.force === true),
    fetchAvatar: core.fetchAvatar,
    async beginLogin() { throw managedError(); },
    async completeLogin() { throw managedError(); },
    cancelLogin() {},
    async logout() { throw managedError(); },
    close() {
      unsubscribeSource();
      source.close();
      core.close();
    },
  };
}
