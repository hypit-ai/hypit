import {
  createStaticHypiHubCredential,
  HypiHubContentGrantError,
  requestHypiHubContentGrant,
  type HypiHubContentGrantRequest,
  type HypiHubContentGrantResponse,
  type HypiHubCredentialSource,
} from "@hypit/hypihub";
import type { PackContentGrantResolver } from "@hypit/application/node";
import { openNodeHypiHubOAuthConnection, type OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";
import { openManagedHypiHubCredentialSource } from "./hypihub-managed-credential.js";

export type NodeContentGrantOptions = {
  readonly baseUrl?: string;
  readonly expectedCdnOrigin?: string;
  readonly apiKey?: string;
  readonly credential?: HypiHubCredentialSource;
  readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
  readonly fetch?: typeof globalThis.fetch;
};

function resolveExpectedCdnOrigin(explicit?: string): string | undefined {
  if (explicit?.trim()) return explicit.trim();
  const configured = process.env.HYPIT_PACKS_CATALOG_URL?.trim();
  if (!configured) return undefined;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.origin;
    }
  } catch {
    // Ignore local filesystem overrides.
  }
  return undefined;
}

async function resolveNodeHypiHubCredential(options: NodeContentGrantOptions = {}): Promise<{
  readonly baseUrl: string;
  readonly credential?: HypiHubCredentialSource;
}> {
  if (options.credential !== undefined) {
    const access = await options.credential.inspectAccess?.().catch(() => undefined);
    const baseUrl = options.baseUrl?.trim() || options.credential.origin;
    return access?.status === "connected" ? { baseUrl, credential: options.credential } : { baseUrl };
  }
  const managedFile = process.env.HYPIT_CREDENTIAL_FILE?.trim();
  if (managedFile !== undefined && managedFile.length > 0) {
    const managed = openManagedHypiHubCredentialSource(managedFile, {
      ...(options.baseUrl?.trim() ? { fallbackOrigin: options.baseUrl.trim() } : {}),
    });
    const access = await managed.inspectAccess?.().catch(() => undefined);
    const baseUrl = options.baseUrl?.trim() || managed.origin;
    return access?.status === "connected" ? { baseUrl, credential: managed } : { baseUrl };
  }
  const baseUrl = options.baseUrl?.trim()
    || process.env.HYPIHUB_BASE_URL?.trim()
    || options.oauth?.baseUrl?.trim()
    || "https://hypit.ai";
  const explicitKey = options.apiKey?.trim() || process.env.HYPIHUB_API_KEY?.trim();
  if (explicitKey !== undefined && explicitKey.length > 0) {
    return { baseUrl, credential: createStaticHypiHubCredential(explicitKey, { baseUrl }) };
  }
  try {
    const connection = openNodeHypiHubOAuthConnection({
      ...(options.oauth ?? {}),
      baseUrl,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    const status = await connection.status();
    if (status.status === "connected" || status.status === "needs-refresh") {
      return { baseUrl, credential: connection };
    }
  } catch {
    // No local OAuth credential available; caller will fail with auth_required.
  }
  return { baseUrl };
}

export async function requestNodeContentGrant(
  request: HypiHubContentGrantRequest,
  options: NodeContentGrantOptions = {},
): Promise<HypiHubContentGrantResponse> {
  const { baseUrl, credential } = await resolveNodeHypiHubCredential(options);
  if (credential === undefined) {
    throw new HypiHubContentGrantError(
      "auth_required",
      `Sign in to Hypit to install Pack "${request.packId}". Run \`hypit auth login\`.`,
      401,
    );
  }
  const expectedCdnOrigin = resolveExpectedCdnOrigin(options.expectedCdnOrigin);
  return await requestHypiHubContentGrant(request, {
    baseUrl,
    ...(expectedCdnOrigin === undefined ? {} : { expectedCdnOrigin }),
    credential,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
}

export function createNodePackContentGrantResolver(
  options: NodeContentGrantOptions = {},
): PackContentGrantResolver {
  return {
    async resolvePack({ packId, revision, claimCode, signal }) {
      const { baseUrl, credential } = await resolveNodeHypiHubCredential(options);
      if (credential === undefined) {
        throw new HypiHubContentGrantError(
          "auth_required",
          `Sign in to Hypit to install Pack "${packId}". Run \`hypit auth login\`.`,
          401,
        );
      }
      const expectedCdnOrigin = resolveExpectedCdnOrigin(options.expectedCdnOrigin);
      const grant = await requestHypiHubContentGrant({
        packId,
        ...(revision === undefined ? {} : { revision }),
        ...(claimCode === undefined ? {} : { claimCode }),
      }, {
        baseUrl,
        ...(expectedCdnOrigin === undefined ? {} : { expectedCdnOrigin }),
        credential,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(signal === undefined ? {} : { signal }),
      });
      return {
        ...grant.object,
        revision: grant.revision,
        expiresAt: grant.expiresAt,
      };
    },
  };
}
