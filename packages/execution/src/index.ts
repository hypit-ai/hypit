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
};

export type ExecutionResourceSource = {
  readonly mediaType: string;
  readonly size?: number;
  readonly bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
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
};

export type ExecutionClientLease = {
  readonly client: ExecutionClient;
  close(): void | Promise<void>;
};

export type ExecutionEnvironment = {
  readonly projection: { readonly id: string; readonly kind: string; readonly title: string };
  connect(): ExecutionClientLease;
  doctor?(capability: string | undefined, signal: AbortSignal): Promise<readonly ExecutionFinding[]>;
  close(): void | Promise<void>;
};
