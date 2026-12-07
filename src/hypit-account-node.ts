import { randomUUID } from "node:crypto";
import type {
  ApplicationAccountBalance,
  ApplicationAccountController,
  ApplicationAccountPendingLogin,
  ApplicationAccountProfile,
  ApplicationAccountProjection,
  ApplicationAccountStatus,
} from "@hypit/application";
import {
  HypiHubClient,
  type HypiHubOAuthConnection,
  type HypiHubOAuthStatus,
} from "@hypit/provider-hypihub";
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
  } | undefined;

  let current: ApplicationAccountProjection = {
    status: "signed-out",
    origin: connection.origin,
  };
  let cachedProfile: ApplicationAccountProfile | undefined;
  let cachedBalance: ApplicationAccountBalance | undefined;
  let lastMetadataFetchAt = 0;
  let refreshing: Promise<ApplicationAccountProjection> | undefined;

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
      status,
      origin: connection.origin,
      ...(signedIn && cachedProfile !== undefined ? { profile: cachedProfile } : {}),
      ...(signedIn && cachedBalance !== undefined ? { balance: cachedBalance } : {}),
      ...(signedIn && expiresAt !== undefined ? { expiresAt } : {}),
      ...(activeAttempt !== undefined ? { pendingLogin: activeAttempt.pending } : {}),
    };
  }

  function updateProjection(next: ApplicationAccountProjection): ApplicationAccountProjection {
    const changed = JSON.stringify(current) !== JSON.stringify(next);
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
        cachedProfile = undefined;
        cachedBalance = undefined;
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
        await refreshMetadata(forceMetadata, signal).catch(() => undefined);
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
    refresh: (signal) => refresh(signal, true),
    async beginLogin(loginOptions) {
      if (closed) throw new Error("Hypit account controller is closed.");
      if (starting) throw new Error("Sign-in is already starting.");
      starting = true;
      try {
        const oauthStatus = await connection.status().catch(() => ({ status: "disconnected" as const }));
        if (oauthStatus.status === "connected" || oauthStatus.status === "needs-refresh") {
          throw new Error("Already signed in to a Hypit account. Sign out first to switch accounts.");
        }
        if (oauthStatus.status === "reconnect") {
          await connection.disconnect().catch(() => undefined);
        }
        if (activeAttempt !== undefined) {
          activeAttempt.transport.cancel();
          activeAttempt = undefined;
        }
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
        const entry = { id, transport, pending };
        activeAttempt = entry;
        updateProjection(buildProjection(current.status, current.expiresAt));
        void transport.result.then(
          async () => {
            if (activeAttempt === entry) activeAttempt = undefined;
            cachedProfile = undefined;
            cachedBalance = undefined;
            lastMetadataFetchAt = 0;
            await refresh(undefined, true);
          },
          () => {
            if (activeAttempt === entry) {
              activeAttempt = undefined;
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
      activeAttempt = undefined;
      entry.transport.cancel();
      updateProjection(buildProjection(current.status, current.expiresAt));
    },
    async logout() {
      if (activeAttempt !== undefined) {
        activeAttempt.transport.cancel();
        activeAttempt = undefined;
      }
      await connection.disconnect();
      cachedProfile = undefined;
      cachedBalance = undefined;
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
