import type { CapabilityDescriptor } from "./descriptor.js";
import type { FieldRestriction } from "./model.js";

export type { CapabilityConstraints, CapabilityDescriptor, CapabilityStatus } from "./descriptor.js";
export type { FieldRestriction } from "./model.js";

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type InvocationAddress = { readonly environment: string; readonly invocation: string };
export class InvocationIdentityConflict extends Error {
  constructor(readonly address: InvocationAddress) { super(`Invocation ${address.invocation} already exists in ${address.environment}.`); }
}
export class InvocationRejected extends Error {}
export type InvocationRequest = {
  readonly capability: string;
  readonly input: JsonValue;
  readonly endpoint?: string;
  /** Reject a quoted submission if the deployment or its credential has changed. */
  readonly expectedBinding?: string;
};

export type QuoteInputs = Readonly<Record<string, {
  readonly mediaType: string;
  readonly size?: number;
  readonly durationSeconds?: number;
}>>;

/**
 * An amount in one currency: an ISO 4217 code such as `USD`, or a service's own account unit named
 * `<service>.<unit>`, such as `hypihub.credit`.
 */
export type Money = { readonly amount: number; readonly currency: string };

/** A published rate: an amount per metered unit, such as `second`, `image`, `request`, `character` or `audio-second`. */
export type PriceRate = Money & { readonly per: string };

/**
 * An Endpoint can supply an amount for the whole
 * request, or its rates per unit with the quantities the total depends on. `cost` and `rates` list the
 * currency the Endpoint bills the account in first; further entries are reference conversions.
 * `external` explicitly delegates billing to the provider. `unavailable` reports a quote failure.
 */
export type EndpointPrice =
  | {
      readonly kind: "estimate"; readonly cost: readonly Money[]; readonly rates: readonly PriceRate[];
      readonly depends: readonly string[]; readonly notes: readonly string[];
    }
  | { readonly kind: "rates"; readonly rates: readonly PriceRate[]; readonly depends: readonly string[]; readonly notes: readonly string[] };

export type ReferencePrice = EndpointPrice & {
  readonly provider: string;
  readonly origin: string;
  readonly scope: "public-reference";
  readonly updatedAt: string;
  readonly freshness: "live" | "cached";
  readonly fetchedAt: string;
};

export type EndpointQuote =
  | EndpointPrice
  | { readonly kind: "external"; readonly notes: readonly string[] }
  | { readonly kind: "unavailable"; readonly reason: string; readonly action?: "sign-in"; readonly reference?: ReferencePrice };

/** An opaque version of this binding, plus the account responsible for its charges. */
export type ExecutionBinding = {
  readonly binding: string;
  readonly billing: "host" | "provider";
};

export type ExecutionQuote = EndpointQuote & ExecutionBinding & {
  readonly environment: string;
  readonly capability: string;
  readonly endpoint: string;
};

export type ExecutionFinding = {
  readonly severity: "info" | "warning" | "error";
  readonly code: string;
  readonly message: string;
};

export type InvocationPhase =
  | "queued" | "submitting" | "running" | "collecting" | "received"
  | "complete" | "failed" | "cancelled";

export type InvocationFailure = { readonly code: string; readonly message: string };
export type InvocationCancellation = "requested" | "accepted" | "confirmed" | "unsupported" | "too-late" | "failed";
export type InvocationHandoff = "available" | "released" | "expired";

export type InvocationObservation = {
  readonly address: InvocationAddress;
  readonly capability: string;
  readonly endpoint: string;
  readonly phase: InvocationPhase;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly receipt?: { readonly id: string };
  readonly progress?: string;
  readonly failure?: InvocationFailure;
  readonly cancellation?: InvocationCancellation;
  readonly handoff?: InvocationHandoff;
};

export type ExecutionResourceSource = {
  readonly mediaType: string;
  readonly size?: number;
  readonly bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  /** Release any underlying read lock if the caller decides not to consume `bytes`. */
  readonly close?: () => void;
};

export type PublicationResource = {
  readonly path: string;
  readonly mediaType: string;
  readonly size: number;
};

export type PublicationOutput = {
  readonly type: string;
  readonly value: JsonValue;
  readonly resources: Readonly<Record<string, PublicationResource>>;
};

export type Publication = {
  readonly format: "hypit.publication";
  readonly address: InvocationAddress;
  readonly capability: string;
  readonly publishedAt: string;
  readonly outputs: Readonly<Record<string, PublicationOutput>>;
};

/**
 * What an Endpoint states it can run for one model right now. `available` restrictions narrow the model's own
 * fields; `unknown` means the Endpoint could not check, for example without a connected account.
 */
export type EndpointSupport =
  | { readonly status: "available"; readonly restrictions: readonly FieldRestriction[] }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "unknown"; readonly reason: string; readonly action?: "sign-in" };

export type ExecutionEndpointProjection = ExecutionBinding & {
  readonly id: string;
  readonly title: string;
  readonly support: EndpointSupport;
};

/** One model in an Environment's Capability Catalog and the Endpoints that can run it, in preference order. */
export type ExecutionCapabilityProjection = {
  readonly descriptor: CapabilityDescriptor;
  /** The deployment-selected Endpoint for callers that only name a model. */
  readonly defaultEndpoint?: string;
  readonly endpoints: readonly ExecutionEndpointProjection[];
};

export type ExecutionClient = {
  readonly environment: string;
  capabilities(options?: { readonly signal?: AbortSignal }): Promise<readonly ExecutionCapabilityProjection[]>;
  defaults?(options?: { readonly signal?: AbortSignal }): Promise<Readonly<Partial<Record<string, string>>>>;
  quote(request: InvocationRequest, options?: { readonly inputs?: QuoteInputs; readonly signal?: AbortSignal }): Promise<ExecutionQuote>;
  start(request: InvocationRequest, options?: {
    readonly inputs?: Readonly<Record<string, ExecutionResourceSource>>;
    readonly invocation?: string;
    readonly signal?: AbortSignal;
  }): Promise<InvocationAddress>;
  get(address: InvocationAddress): Promise<InvocationObservation | undefined>;
  observe(address: InvocationAddress, options?: { readonly signal?: AbortSignal }): AsyncIterable<InvocationObservation>;
  wait(address: InvocationAddress, options?: { readonly signal?: AbortSignal }): Promise<InvocationObservation>;
  cancel(address: InvocationAddress): Promise<InvocationObservation>;
  publication(address: InvocationAddress): Promise<Publication | undefined>;
  openResource(address: InvocationAddress, output: string, resource: string): Promise<ExecutionResourceSource>;
  /** Confirm consumption of a terminal Invocation and immediately delete its ephemeral Delivery Spool payload. */
  release(address: InvocationAddress): Promise<boolean>;
};

export type ExecutionClientLease = {
  readonly client: ExecutionClient;
  close(): void | Promise<void>;
};

export type ExecutionEnvironment = {
  readonly projection: { readonly id: string; readonly kind: string; readonly title: string };
  connect(): ExecutionClientLease;
  /** Snapshot currently active (non-terminal) Invocations for host job tracking and idle protection. */
  activeInvocations?(): readonly InvocationObservation[];
  /** Subscribe to Invocation lifecycle transitions (admission, progress, completion, release). */
  subscribeInvocations?(listener: (observation: InvocationObservation) => void): () => void;
  doctor?(capability: string | undefined, signal: AbortSignal): Promise<readonly ExecutionFinding[]>;
  close(): void | Promise<void>;
};

export type RunAndCollectOptions = {
  readonly inputs?: Readonly<Record<string, ExecutionResourceSource>>;
  readonly invocation?: string;
  readonly signal?: AbortSignal;
  /** Keep the Delivery Spool payload after `collect` succeeds instead of releasing it immediately (default: `false`). */
  readonly keep?: boolean;
};

export type RunAndCollectHandle = {
  readonly address: InvocationAddress;
  readonly observation: InvocationObservation;
  readonly publication: Publication;
  readonly openResource: (output: string, resource: string) => Promise<ExecutionResourceSource>;
};

export type RunAndCollectResult<Result> = {
  readonly address: InvocationAddress;
  readonly observation: InvocationObservation;
  readonly publication: Publication;
  readonly released: boolean;
  readonly value: Result;
};

/**
 * Thin TypeScript bracket helper around the atomic `start -> wait -> publication -> openResource -> release` lifecycle.
 * Leaves the Delivery Spool intact if `collect` throws or is aborted so the caller can recover via `address`.
 */
export async function runAndCollect<Result>(
  client: ExecutionClient,
  request: InvocationRequest,
  collect: (handle: RunAndCollectHandle) => Promise<Result> | Result,
  options: RunAndCollectOptions = {},
): Promise<RunAndCollectResult<Result>> {
  const { inputs, invocation, signal, keep } = options;
  signal?.throwIfAborted();
  const address = await client.start(request, {
    ...(inputs === undefined ? {} : { inputs }),
    ...(invocation === undefined ? {} : { invocation }),
    ...(signal === undefined ? {} : { signal }),
  });
  const observation = await client.wait(address, signal === undefined ? {} : { signal });
  if (observation.phase === "failed") {
    throw Object.assign(
      new InvocationRejected(observation.failure?.message ?? `Invocation ${address.invocation} failed.`),
      {
        category: "rejected",
        code: observation.failure?.code ?? "invocation-failed",
        owner: "execution",
        address,
        observation,
      },
    );
  }
  if (observation.phase === "cancelled") {
    throw Object.assign(new Error(`Invocation ${address.invocation} was cancelled.`), {
      category: "conflict",
      code: "invocation-cancelled",
      owner: "execution",
      address,
      observation,
    });
  }
  if (observation.phase !== "complete") {
    throw Object.assign(new Error(`Invocation ${address.invocation} ended in unexpected phase ${observation.phase}.`), {
      category: "internal",
      code: "invocation-unexpected-phase",
      owner: "execution",
      address,
      observation,
    });
  }
  const publication = await client.publication(address);
  if (publication === undefined) {
    throw Object.assign(new Error(`Publication for Invocation ${address.invocation} is unavailable.`), {
      category: "not-found",
      code: "publication-unavailable",
      owner: "execution",
      address,
      observation,
    });
  }

  const opened: ExecutionResourceSource[] = [];
  let value: Result;
  try {
    value = await collect({
      address,
      observation,
      publication,
      openResource: async (output, resource) => {
        const source = await client.openResource(address, output, resource);
        opened.push(source);
        return source;
      },
    });
  } finally {
    for (const source of opened) source.close?.();
  }

  signal?.throwIfAborted();
  const released = keep === true ? false : await client.release(address).catch(() => false);
  return { address, observation, publication, released, value };
}
