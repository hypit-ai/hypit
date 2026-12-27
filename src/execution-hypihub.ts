import { randomUUID } from "node:crypto";
import type { CapabilityProtocolId } from "@hypit/execution/model";
import type { ExecutionAuthorizationAttempt, ExecutionAuthorization, NodeExecutionDeployment } from "@hypit/execution/node";
import { HypitError } from "@hypit/project";
import type { HypiHubCredentialSource, HypiHubOAuthConnection } from "@hypit/provider-hypihub";
import { openNodeHypiHubEnvironment } from "./execution-node.js";
import { beginNodeHypiHubAuthorization, openNodeHypiHubOAuthConnection, type NodeHypiHubAuthorization } from "./hypihub-auth-node.js";

function isOAuthConnection(credential: HypiHubCredentialSource): credential is HypiHubOAuthConnection {
  return "disconnect" in credential && "status" in credential && "beginAuthorization" in credential;
}

function managedAuthorization(credential: HypiHubCredentialSource): ExecutionAuthorization {
  const managedError = () => new HypitError(
    "conflict",
    "managed-account",
    "Execution credentials are managed by the external host.",
  );
  return {
    async status() {
      const inspected = await credential.inspectAccess?.().catch(() => undefined);
      if (inspected?.status === "connected") {
        return { status: "connected", expiresAt: Date.now() + 3_600_000 };
      }
      return { status: "disconnected" };
    },
    async disconnect() { throw managedError(); },
    async begin() { throw managedError(); },
    observe() { throw managedError(); },
    async complete() { throw managedError(); },
    cancel() {},
    close() {},
  };
}

function authorization(connection: HypiHubOAuthConnection, onAuthorizationChanged?: () => void): ExecutionAuthorization {
  let attempt: { readonly transport: NodeHypiHubAuthorization; observation: ExecutionAuthorizationAttempt } | undefined;
  let starting = false;
  let closed = false;
  function selected(id: string) {
    if (attempt?.observation.id !== id) throw new Error("Unknown Hypit authorization attempt.");
    return attempt;
  }
  return {
    status: () => connection.status(),
    async disconnect() {
      await connection.disconnect();
      onAuthorizationChanged?.();
    },
    async begin(manual) {
      if (closed || starting || attempt?.observation.state === "pending") {
        throw new Error("An authorization attempt is already open or its host is closing.");
      }
      starting = true;
      try {
        const transport = await beginNodeHypiHubAuthorization(connection, { manual });
        if (closed) { transport.cancel(); throw new Error("The authorization host is closing."); }
        const base = { id: randomUUID(), authorizationUrl: transport.authorizationUrl, expiresAt: transport.expiresAt };
        const entry: NonNullable<typeof attempt> = { transport, observation: { ...base, state: "pending" } };
        attempt = entry;
        void transport.result.then(
          status => {
            entry.observation = { ...base, state: "complete", connection: status };
            onAuthorizationChanged?.();
          },
          error => { entry.observation = { ...base, state: "failed", error: error instanceof Error ? error.message : "Hypit authorization failed." }; },
        );
        return entry.observation;
      } finally {
        starting = false;
      }
    },
    observe: id => selected(id).observation,
    async complete(id, proof) {
      const entry = selected(id);
      if (entry.observation.state === "pending") await entry.transport.submit(proof);
      return entry.observation;
    },
    cancel: id => { selected(id).transport.cancel(); },
    close() { closed = true; attempt?.transport.cancel(); },
  };
}

/** Compose the user-level HypiHub account and durable Environment once in the local distribution. */
export async function openLocalHypiHubDeployment({
  credential = openNodeHypiHubOAuthConnection(),
  onAuthorizationChanged,
  onCatalogUpdated,
  ...options
}: {
  readonly credential?: HypiHubOAuthConnection | HypiHubCredentialSource;
  readonly dataRoot?: string;
  readonly spoolRoot?: string | ((environmentId: string) => string);
  readonly cacheRoot?: string;
  readonly modelsDataRoot?: string;
  readonly catalogUrl?: string | null;
  readonly hostAccount?: boolean;
  readonly accountConcurrency?: number;
  readonly protocolConcurrency?: Readonly<Partial<Record<CapabilityProtocolId, number>>>;
  readonly modelConcurrency?: Readonly<Record<string, number>>;
  readonly pollIntervalMs?: number;
  readonly uploadConcurrency?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly capabilities?: readonly string[];
  readonly onAuthorizationChanged?: () => void;
  readonly onCatalogUpdated?: () => void;
} = {}): Promise<NodeExecutionDeployment & {
  readonly invalidateModels: () => void;
  readonly checkCatalog: () => void;
  readonly setAccountConcurrency: (limit: number) => void;
}> {
  let invalidateModels = () => {};
  let checkCatalog = () => {};
  const environment = await openNodeHypiHubEnvironment({
    ...options,
    credential,
    baseUrl: credential.origin,
    ...(onCatalogUpdated === undefined ? {} : { onCatalogUpdated: () => onCatalogUpdated() }),
    onProviderReady: (hooks) => {
      invalidateModels = hooks.invalidateModels;
      checkCatalog = hooks.checkCatalog;
    },
  });
  const handleAuthChange = () => {
    invalidateModels();
    onAuthorizationChanged?.();
  };
  return {
    environment,
    authorization: isOAuthConnection(credential)
      ? authorization(credential, handleAuthChange)
      : managedAuthorization(credential),
    invalidateModels: () => invalidateModels(),
    checkCatalog: () => checkCatalog(),
    setAccountConcurrency: limit => environment.setAccountConcurrency(limit),
  };
}
