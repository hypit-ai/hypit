import {
  requestHypiHubContentGrant,
  type HypiHubAuthentication,
  type HypiHubContentGrantRequest,
  type HypiHubContentGrantResponse,
} from "@hypit/provider-hypihub";
import type { LibraryContentGrantResolver } from "@hypit/application/node";
import { openNodeHypiHubOAuthConnection, type OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";

export type NodeContentGrantOptions = {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
  readonly fetch?: typeof globalThis.fetch;
};

async function resolveNodeHypiHubAuth(options: NodeContentGrantOptions = {}): Promise<{
  readonly baseUrl: string;
  readonly auth?: HypiHubAuthentication;
}> {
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

export function createNodeLibraryContentGrantResolver(
  options: NodeContentGrantOptions = {},
): LibraryContentGrantResolver {
  return {
    async resolvePackage({ packageName, revision, signal }) {
      const { baseUrl, auth } = await resolveNodeHypiHubAuth(options);
      const grant = await requestHypiHubContentGrant({
        kind: "package",
        id: packageName,
        ...(revision === undefined ? {} : { revision }),
      }, {
        baseUrl,
        ...(auth === undefined ? {} : { auth }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (grant.objects.tarball === undefined) {
        throw new Error(`Content grant for package "${packageName}" did not include a signed tarball URL.`);
      }
      return {
        tarball: grant.objects.tarball,
        ...(grant.objects.blobs === undefined ? {} : { blobs: grant.objects.blobs }),
      };
    },

    async resolveAsset({ assetId, revision, signal }) {
      const { baseUrl, auth } = await resolveNodeHypiHubAuth(options);
      const grant = await requestHypiHubContentGrant({
        kind: "asset",
        id: assetId,
        ...(revision === undefined ? {} : { revision }),
      }, {
        baseUrl,
        ...(auth === undefined ? {} : { auth }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (grant.objects.asset === undefined) {
        throw new Error(`Content grant for asset "${assetId}" did not include a signed asset URL.`);
      }
      return grant.objects.asset;
    },
  };
}
