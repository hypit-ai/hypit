import {
  requestHypiHubContentGrant,
  type HypiHubAuthentication,
  type HypiHubContentGrantRequest,
  type HypiHubContentGrantResponse,
  type HypiHubCredentialSource,
} from "@hypit/provider-hypihub";
import type { PackContentGrantResolver } from "@hypit/application/node";
import { openNodeHypiHubOAuthConnection, type OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";
import { openManagedHypiHubCredentialSource } from "./hypihub-managed-credential.js";

export type NodeContentGrantOptions = {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly credential?: HypiHubCredentialSource;
  readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
  readonly fetch?: typeof globalThis.fetch;
};

async function resolveNodeHypiHubAuth(options: NodeContentGrantOptions = {}): Promise<{
  readonly baseUrl: string;
  readonly auth?: HypiHubAuthentication;
}> {
  if (options.credential !== undefined) {
    const access = await options.credential.inspectAccess?.().catch(() => undefined);
    if (access?.status === "connected") {
      return { baseUrl: options.baseUrl?.trim() || options.credential.origin, auth: { credential: options.credential } };
    }
    return { baseUrl: options.baseUrl?.trim() || options.credential.origin };
  }
  const managedFile = process.env.HYPIT_CREDENTIAL_FILE?.trim();
  if (managedFile !== undefined && managedFile.length > 0) {
    const managed = openManagedHypiHubCredentialSource(managedFile, {
      ...(options.baseUrl?.trim() ? { fallbackOrigin: options.baseUrl.trim() } : {}),
    });
    const access = await managed.inspectAccess?.().catch(() => undefined);
    if (access?.status === "connected") {
      return { baseUrl: options.baseUrl?.trim() || managed.origin, auth: { credential: managed } };
    }
    return { baseUrl: options.baseUrl?.trim() || managed.origin };
  }
  const baseUrl = options.baseUrl?.trim()
    || process.env.HYPIHUB_BASE_URL?.trim()
    || options.oauth?.baseUrl?.trim()
    || "https://hypit.ai";
  const explicitKey = options.apiKey?.trim() || process.env.HYPIHUB_API_KEY?.trim();
  if (explicitKey !== undefined && explicitKey.length > 0) {
    return { baseUrl, auth: { apiKey: explicitKey } };
  }
  try {
    const connection = openNodeHypiHubOAuthConnection({
      ...(options.oauth ?? {}),
      baseUrl,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    const status = await connection.status();
    if (status.status === "connected" || status.status === "needs-refresh") {
      return { baseUrl, auth: { credential: connection } };
    }
  } catch {
    // Fall through to unauthenticated grant (allows free entitlements or returns server auth_required).
  }
  return { baseUrl };
}

export async function requestNodeContentGrant(
  request: HypiHubContentGrantRequest,
  options: NodeContentGrantOptions = {},
): Promise<HypiHubContentGrantResponse> {
  const { baseUrl, auth } = await resolveNodeHypiHubAuth(options);
  return await requestHypiHubContentGrant(request, {
    baseUrl,
    ...(auth === undefined ? {} : { auth }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
}

export function createNodePackContentGrantResolver(
  options: NodeContentGrantOptions = {},
): PackContentGrantResolver {
  return {
    async resolvePack({ packId, revision, claimCode, signal }) {
      const { baseUrl, auth } = await resolveNodeHypiHubAuth(options);
      const grant = await requestHypiHubContentGrant({
        packId,
        ...(revision === undefined ? {} : { revision }),
        ...(claimCode === undefined ? {} : { claimCode }),
      }, {
        baseUrl,
        ...(auth === undefined ? {} : { auth }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(signal === undefined ? {} : { signal }),
      });
      return grant.object;
    },
  };
}
