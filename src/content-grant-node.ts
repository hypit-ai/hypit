import { HypiHubContentGrantError, requestHypiHubContentGrant } from "@hypit/hypihub";
import type { PackContentGrantResolver } from "@hypit/application/node";
import type { NodeHypiHubAccess } from "./community-node.js";

/** Origin of the files of Packs. `HYPIT_CDN_ORIGIN` names that of a test environment. */
export function nodeHypitCdnOrigin(): string | undefined {
  return process.env.HYPIT_CDN_ORIGIN?.trim() || undefined;
}

/** Asks HypiHub for the address of a Pack with the login of this computer. */
export function createNodePackContentGrantResolver(access: NodeHypiHubAccess): PackContentGrantResolver {
  return {
    async resolvePack({ packId, version, signal }) {
      const credential = await access.current();
      if (credential === undefined) {
        throw new HypiHubContentGrantError("missing_token", `Sign in to Hypit to install Pack "${packId}". Run \`hypit auth login\`.`, 401);
      }
      const expectedCdnOrigin = nodeHypitCdnOrigin();
      const { object, version: granted, contents, expiresAt } = await requestHypiHubContentGrant({
        packId, ...(version === undefined ? {} : { version }),
      }, {
        credential,
        ...(expectedCdnOrigin === undefined ? {} : { expectedCdnOrigin }),
        ...(signal === undefined ? {} : { signal }),
      });
      return { ...object, version: granted, contents, expiresAt };
    },
  };
}
