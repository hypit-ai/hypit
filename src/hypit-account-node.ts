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
import {
  fetchWithHypiHubCredential,
  HypiHubClient,
  HypiHubOAuthError,
  type HypiHubOAuthConnection,
  type HypiHubOAuthStatus,
} from "@hypit/hypihub";
import { beginNodeHypiHubAuthorization, type NodeHypiHubAuthorization } from "./hypihub-auth-node.js";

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

type AccountCoreOptions = CreateNodeHypitAccountControllerOptions & {
  readonly getPendingLogin: () => ApplicationAccountPendingLogin | undefined;
  readonly getLastError: () => string | undefined;
  readonly onSignedIn: () => void;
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

function createAccountCore(connection: HypiHubOAuthConnection, options: AccountCoreOptions) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const client = new HypiHubClient({
    credential: connection,
    baseUrl: connection.origin,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    requestTimeoutMs: 12_000,
  });

  const listeners = new Set<() => void>();
  let closed = false;
  let current: ApplicationAccountProjection = {
    status: "signed-out",
    origin: connection.origin,
  };
  let cachedProfile: ApplicationAccountProfile | undefined;
  let cachedBalance: ApplicationAccountBalance | undefined;
  let cachedAvatar: { readonly url: string; readonly avatar: ApplicationAccountAvatar; readonly fetchedAt: number } | undefined;
  let lastMetadataFetchAt = 0;
  let refreshing: Promise<ApplicationAccountProjection> | undefined;

  function emit(): void {
    options.onChanged?.();
    for (const listener of listeners) {
      try { listener(); } catch { /* Listener errors cannot veto account updates. */ }
    }
  }

  function clearMetadataCache(): void {
    cachedProfile = undefined;
    cachedBalance = undefined;
    cachedAvatar = undefined;
    lastMetadataFetchAt = 0;
  }

  function buildProjection(status: ApplicationAccountStatus, expiresAt?: number): ApplicationAccountProjection {
    const signedIn = status === "signed-in" || status === "needs-refresh";
    const pendingLogin = options.getPendingLogin();
    const lastError = options.getLastError();
    return {
      status,
      origin: connection.origin,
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

  async function readStatus(): Promise<HypiHubOAuthStatus> {
    try {
      const status = await connection.status();
      if (status.status !== "needs-refresh") return status;
      await connection.accessToken().catch(() => undefined);
      return await connection.status().catch(() => status);
    } catch {
      return { status: "disconnected" };
    }
  }

  async function refresh(signal?: AbortSignal, forceMetadata = false): Promise<ApplicationAccountProjection> {
    // A refresh that is already running may have read the profile before the change that this one is about.
    if (forceMetadata) await refreshing?.catch(() => undefined);
    if (closed) return current;
    const task = refreshing ??= (async () => {
      const state = await readStatus();
      if (state.status === "disconnected" || state.status === "reconnect") {
        clearMetadataCache();
        return updateProjection(buildProjection(mapAccountStatus(state.status)));
      }
      options.onSignedIn();
      await refreshMetadata(forceMetadata, signal).catch(() => undefined);
      return updateProjection(buildProjection(mapAccountStatus(state.status), state.expiresAt));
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
    const origin = connection.origin;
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
  }

  // Covers sign-in, sign-out and account switches started by any holder of the connection.
  const unsubscribe = connection.subscribe(() => {
    clearMetadataCache();
    void refresh(undefined, true).catch(() => undefined);
  });

  return {
    isClosed: () => closed,
    observe: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    fetchAvatar,
    syncProjection(status = current.status, expiresAt = current.expiresAt) {
      return updateProjection(buildProjection(status, expiresAt));
    },
    close() {
      closed = true;
      unsubscribe();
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
  } | undefined;
  let lastError: string | undefined;

  const core = createAccountCore(connection, {
    ...options,
    getPendingLogin: () => activeAttempt?.pending,
    getLastError: () => lastError,
    onSignedIn: () => { lastError = undefined; },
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
        const entry = { id, transport, pending };
        activeAttempt = entry;
        core.syncProjection();
        void transport.result.then(
          async () => {
            if (activeAttempt === entry) activeAttempt = undefined;
            lastError = undefined;
            await core.refresh(undefined, true);
          },
          (error) => {
            if (activeAttempt === entry) {
              activeAttempt = undefined;
              const cancelled = error instanceof HypiHubOAuthError && error.code === "hypihub-authorization-cancelled";
              if (!cancelled) {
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
      return await core.refresh(undefined, true);
    },
    cancelLogin(id) {
      if (activeAttempt === undefined) return;
      if (id !== undefined && activeAttempt.id !== id) return;
      const entry = activeAttempt;
      activeAttempt = undefined;
      lastError = undefined;
      entry.transport.cancel();
      core.syncProjection();
    },
    async logout() {
      if (activeAttempt !== undefined) {
        activeAttempt.transport.cancel();
        activeAttempt = undefined;
      }
      lastError = undefined;
      await connection.disconnect();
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
