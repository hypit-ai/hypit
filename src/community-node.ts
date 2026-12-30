import {
  CommunityRequestError,
  type ApplicationCommunityService,
  type CommunityRequestInit,
} from "@hypit/application";
import {
  createStaticHypiHubCredential,
  fetchWithHypiHubCredential,
  HypiHubOAuthError,
  type HypiHubCredentialSource,
} from "@hypit/hypihub";
import { openNodeHypiHubOAuthConnection } from "./hypihub-auth-node.js";

const requestTimeoutMs = 30_000;
/** These copy or delete the public files of a Pack, for which HypiHub takes up to two minutes. */
const publicationChange = /\/(?:publish|unpublish|live-version)$/u;
const publicationTimeoutMs = 150_000;

/** The API key in the environment, or the login of this computer. */
function selectCredential(): HypiHubCredentialSource {
  const key = process.env.HYPIHUB_API_KEY?.trim();
  const baseUrl = process.env.HYPIHUB_BASE_URL?.trim();
  return key ? createStaticHypiHubCredential(key, baseUrl ? { baseUrl } : {}) : openNodeHypiHubOAuthConnection();
}

export type NodeHypiHubAccess = {
  readonly origin: string;
  /** The credential while an account is signed in. */
  current(): Promise<HypiHubCredentialSource | undefined>;
};

export function openNodeHypiHubAccess(given?: HypiHubCredentialSource): NodeHypiHubAccess {
  let credential = given;
  const source = () => (credential ??= selectCredential());
  return {
    get origin() {
      return source().origin;
    },
    async current() {
      const access = await source().inspectAccess?.().catch(() => undefined);
      return access?.status === "connected" || access?.status === "needs-refresh" ? source() : undefined;
    },
  };
}

/** `fetch` says only that it failed. What happened is in the error behind it. */
function connectionFailure(error: unknown): string {
  let cause = error;
  while (cause instanceof Error && cause.cause instanceof Error) cause = cause.cause;
  const { code } = cause as { readonly code?: unknown };
  return cause instanceof Error && cause.message !== "" ? cause.message : typeof code === "string" ? code : "The connection failed.";
}

const profilePaths = new Set(["/v1/profile", "/v1/profile/avatar"]);

/** Only the community and the profile are reachable, however a path from a page is written. */
function communityAddress(origin: string, path: string): string {
  const url = new URL(path, origin);
  const plain = url.origin === origin && `${url.pathname}${url.search}` === path.replace(/\?$/u, "")
    && !/%(?:2e|2f|5c)|\/\//iu.test(url.pathname);
  if (!plain || !(url.pathname.startsWith("/v1/community/") || profilePaths.has(url.pathname))) {
    throw new CommunityRequestError(400, "invalid_request", `${path} is not an address of the community.`);
  }
  return url.href;
}

export function openNodeCommunity(access: NodeHypiHubAccess): ApplicationCommunityService {
  async function send(path: string, init: CommunityRequestInit = {}): Promise<Response> {
    const address = communityAddress(access.origin, path);
    const timeout = AbortSignal.timeout(publicationChange.test(path) ? publicationTimeoutMs : requestTimeoutMs);
    const signal = init.signal === undefined ? timeout : AbortSignal.any([init.signal, timeout]);
    const request: RequestInit = {
      method: init.method ?? "GET",
      headers: { accept: "application/json", ...(init.contentType === undefined ? {} : { "content-type": init.contentType }) },
      ...(init.body === undefined ? {} : { body: init.body as NonNullable<RequestInit["body"]> }),
      signal,
      redirect: "error",
    };
    const ask = async () => {
      const credential = await access.current();
      return credential === undefined
        ? await fetch(address, request)
        : await fetchWithHypiHubCredential(fetch, credential, address, request);
    };
    try {
      return await ask().catch((error: unknown) => {
        // The server may close an idle connection just as it is used again.
        if (request.method !== "GET" || signal.aborted || error instanceof HypiHubOAuthError) throw error;
        return ask();
      });
    } catch (error) {
      init.signal?.throwIfAborted();
      if (error instanceof HypiHubOAuthError && error.code === "hypihub-authorization-required") {
        throw new CommunityRequestError(401, "missing_token", error.message);
      }
      throw new CommunityRequestError(503, "community_unreachable", `The community cannot be reached. ${connectionFailure(error)}`);
    }
  }

  return {
    signedIn: async () => await access.current() !== undefined,
    send,
    async request<T>(path: string, init: { readonly method?: string; readonly body?: unknown; readonly signal?: AbortSignal } = {}): Promise<T> {
      const answer = await send(path, {
        ...(init.method === undefined ? {} : { method: init.method }),
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body), contentType: "application/json" }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      });
      if (!answer.ok) throw await CommunityRequestError.of(answer);
      return (answer.status === 204 ? undefined : await answer.json()) as T;
    },
  };
}
