import type { CapabilityDescriptor } from "./descriptor.js";
import type { FieldRestriction } from "./model.js";

export type { CapabilityConstraints, CapabilityDescriptor, CapabilityStatus } from "./descriptor.js";
export type { FieldRestriction } from "./model.js";

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export class InvocationIdentityConflict extends Error {
  constructor(readonly invocation: string) { super(`Invocation ${invocation} already exists.`); }
}
export class InvocationRejected extends Error {}
export type InvocationRequest = {
  readonly capability: string;
  readonly input: JsonValue;
  /** Reject a quoted submission if the account or deployment binding has changed. */
  readonly expectedBinding?: string;
};

export type QuoteInputMetadata = {
  readonly mediaType: string;
  readonly size?: number;
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly frameRate?: number;
};

export type QuoteInputs = Readonly<Record<string, QuoteInputMetadata>>;

/**
 * An amount in one currency: an ISO 4217 code such as `USD`, or Hypit's account credit unit `hypihub.credit`.
 */
export type Money = { readonly amount: number; readonly currency: string };

/** A published rate: an amount per metered unit, such as `second`, `image`, `request`, `character` or `audio-second`. */
export type PriceRate = Money & { readonly per: string };

/**
 * A priced quote for one request: either a total estimate or unit rates with the quantities the total depends on.
 * `cost` and `rates` list the account settlement currency first; further entries are reference conversions.
 */
export type CapabilityPrice =
  | {
      readonly kind: "estimate"; readonly cost: readonly Money[]; readonly rates: readonly PriceRate[];
      readonly depends: readonly string[]; readonly notes: readonly string[];
    }
  | { readonly kind: "rates"; readonly rates: readonly PriceRate[]; readonly depends: readonly string[]; readonly notes: readonly string[] };

export type ReferencePrice = CapabilityPrice & {
  readonly origin: string;
  readonly scope: "public-reference";
  readonly updatedAt: string;
  readonly freshness: "live" | "cached";
  readonly fetchedAt: string;
};

export type CapabilityQuote =
  | CapabilityPrice
  | { readonly kind: "unavailable"; readonly reason: string; readonly action?: "sign-in"; readonly reference?: ReferencePrice };

export type ExecutionQuote = CapabilityQuote & {
  readonly capability: string;
  readonly binding: string;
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
  readonly invocation: string;
  readonly capability: string;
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
  readonly invocation: string;
  readonly capability: string;
  readonly publishedAt: string;
  readonly outputs: Readonly<Record<string, PublicationOutput>>;
};

export type SelectedPublicationResource = {
  readonly output: string;
  readonly resource: string;
  readonly mediaType: string;
  readonly path: string;
  readonly size: number;
};

/** Return Publication output resource names ordered by output array declaration first, then lexicographically. */
export function orderedPublicationResourceNames(output: PublicationOutput): readonly string[] {
  const names = Object.keys(output.resources);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const value = output.value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const key of ["images", "videos", "audios"]) {
      const candidate = (value as Readonly<Record<string, unknown>>)[key];
      if (!Array.isArray(candidate)) continue;
      for (const item of candidate) {
        if (typeof item === "string" && Object.hasOwn(output.resources, item) && !seen.has(item)) {
          seen.add(item);
          ordered.push(item);
        }
      }
    }
  }
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (!seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  }
  return ordered;
}

/** Select ordered Publication resources with optional output and resource name filters. */
export function selectPublicationResources(
  publication: Publication,
  options: { readonly output?: string; readonly resource?: string } = {},
): readonly SelectedPublicationResource[] {
  const filterOutput = options.output;
  const filterResource = options.resource;
  const outputNames = filterOutput !== undefined
    ? (() => {
        if (!Object.hasOwn(publication.outputs, filterOutput)) {
          throw Object.assign(new Error(`Publication has no output named ${filterOutput}.`), {
            category: "not-found", code: "output-not-found", owner: "execution",
          });
        }
        return [filterOutput];
      })()
    : Object.keys(publication.outputs).sort((a, b) => a.localeCompare(b));

  const selected: SelectedPublicationResource[] = [];
  for (const outputName of outputNames) {
    const output = publication.outputs[outputName]!;
    for (const resourceName of orderedPublicationResourceNames(output)) {
      if (filterResource !== undefined && resourceName !== filterResource) continue;
      const resource = output.resources[resourceName]!;
      selected.push({
        output: outputName,
        resource: resourceName,
        mediaType: resource.mediaType,
        path: resource.path,
        size: resource.size,
      });
    }
  }

  if (selected.length === 0) {
    throw Object.assign(
      new Error(
        filterResource !== undefined
          ? `Publication has no resource named ${filterResource}${filterOutput === undefined ? "" : ` in output ${filterOutput}`}.`
          : "Publication contains no resources.",
      ),
      { category: "not-found", code: "resource-not-found", owner: "execution" },
    );
  }
  return selected;
}

/**
 * Live runtime availability for one model. `available` restrictions narrow the model's declared fields;
 * `unknown` means availability could not be checked (for example before signing in to Hypit).
 */
export type CapabilitySupport =
  | { readonly status: "available"; readonly restrictions: readonly FieldRestriction[] }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "unknown"; readonly reason: string; readonly action?: "sign-in" };

/** One model in the official Capability Catalog paired with its live Hypit runtime availability. */
export type ExecutionCapabilityProjection = {
  readonly descriptor: CapabilityDescriptor;
  readonly binding?: string;
  readonly support: CapabilitySupport;
};

export type ExecutionClient = {
  capabilities(options?: { readonly signal?: AbortSignal }): Promise<readonly ExecutionCapabilityProjection[]>;
  defaults?(options?: { readonly signal?: AbortSignal }): Promise<Readonly<Partial<Record<string, string>>>>;
  quote(request: InvocationRequest, options?: { readonly inputs?: QuoteInputs; readonly signal?: AbortSignal }): Promise<ExecutionQuote>;
  start(request: InvocationRequest, options?: {
    readonly inputs?: Readonly<Record<string, ExecutionResourceSource>>;
    readonly invocation?: string;
    readonly signal?: AbortSignal;
  }): Promise<string>;
  get(invocation: string): Promise<InvocationObservation | undefined>;
  observe(invocation: string, options?: { readonly signal?: AbortSignal }): AsyncIterable<InvocationObservation>;
  wait(invocation: string, options?: { readonly signal?: AbortSignal }): Promise<InvocationObservation>;
  cancel(invocation: string): Promise<InvocationObservation>;
  publication(invocation: string): Promise<Publication | undefined>;
  openResource(invocation: string, output: string, resource: string): Promise<ExecutionResourceSource>;
  /** Confirm consumption of a terminal Invocation and immediately delete its ephemeral Delivery Spool payload. */
  release(invocation: string): Promise<boolean>;
};

export type ExecutionClientLease = {
  readonly client: ExecutionClient;
  close(): void | Promise<void>;
};

export type ExecutionRuntime = {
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
  readonly invocation: string;
  readonly observation: InvocationObservation;
  readonly publication: Publication;
  readonly openResource: (output: string, resource: string) => Promise<ExecutionResourceSource>;
};

export type RunAndCollectResult<Result> = {
  readonly invocation: string;
  readonly observation: InvocationObservation;
  readonly publication: Publication;
  readonly released: boolean;
  readonly value: Result;
};

/**
 * Thin TypeScript bracket helper around the atomic `start -> wait -> publication -> openResource -> release` lifecycle.
 * Leaves the Delivery Spool intact if `collect` throws or is aborted so the caller can recover via `invocation`.
 */
export async function runAndCollect<Result>(
  client: ExecutionClient,
  request: InvocationRequest,
  collect: (handle: RunAndCollectHandle) => Promise<Result> | Result,
  options: RunAndCollectOptions = {},
): Promise<RunAndCollectResult<Result>> {
  const { inputs, invocation: requestedId, signal, keep } = options;
  signal?.throwIfAborted();
  const invocation = await client.start(request, {
    ...(inputs === undefined ? {} : { inputs }),
    ...(requestedId === undefined ? {} : { invocation: requestedId }),
    ...(signal === undefined ? {} : { signal }),
  });
  const observation = await client.wait(invocation, signal === undefined ? {} : { signal });
  if (observation.phase === "failed") {
    throw Object.assign(
      new InvocationRejected(observation.failure?.message ?? `Invocation ${invocation} failed.`),
      {
        category: "rejected",
        code: observation.failure?.code ?? "invocation-failed",
        owner: "execution",
        invocation,
        observation,
      },
    );
  }
  if (observation.phase === "cancelled") {
    throw Object.assign(new Error(`Invocation ${invocation} was cancelled.`), {
      category: "conflict",
      code: "invocation-cancelled",
      owner: "execution",
      invocation,
      observation,
    });
  }
  if (observation.phase !== "complete") {
    throw Object.assign(new Error(`Invocation ${invocation} ended in unexpected phase ${observation.phase}.`), {
      category: "internal",
      code: "invocation-unexpected-phase",
      owner: "execution",
      invocation,
      observation,
    });
  }
  const publication = await client.publication(invocation);
  if (publication === undefined) {
    throw Object.assign(new Error(`Publication for Invocation ${invocation} is unavailable.`), {
      category: "not-found",
      code: "publication-unavailable",
      owner: "execution",
      invocation,
      observation,
    });
  }

  const opened: ExecutionResourceSource[] = [];
  let value: Result;
  try {
    value = await collect({
      invocation,
      observation,
      publication,
      openResource: async (output, resource) => {
        const source = await client.openResource(invocation, output, resource);
        opened.push(source);
        return source;
      },
    });
  } finally {
    for (const source of opened) source.close?.();
  }

  signal?.throwIfAborted();
  const released = keep === true ? false : await client.release(invocation).catch(() => false);
  return { invocation, observation, publication, released, value };
}
