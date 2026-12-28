import type {
  CapabilityQuote, CapabilitySupport, ExecutionResourceSource, InvocationFailure, JsonValue, PublicationResource,
  QuoteInputs, ReferencePrice,
} from "./index.js";
import type { Capability, InvocationInputs } from "./model.js";

export type BackendReceipt = {
  /** Public, non-secret remote task or request identity. */
  readonly id: string;
  /** Private JSON resume data. Do not include credentials. */
  readonly resume?: JsonValue;
};

export type BackendInputSource = ExecutionResourceSource & {
  /** Local staged file path when backed by disk storage (enables streaming hash and ranged multipart upload). */
  readonly filePath?: string;
};

export type BackendContext<Request extends JsonValue = JsonValue> = {
  /** Stable across the Invocation. Backends can use this as an idempotency key. */
  readonly invocation: string;
  readonly request: Request;
  readonly signal: AbortSignal;
  openInput(name: string): BackendInputSource;
};

export type BackendRecoveryContext<Request extends JsonValue = JsonValue> = BackendContext<Request> & {
  readonly receipt: BackendReceipt;
};

export type BackendPending = { readonly status: "pending"; readonly retryAfterMs: number; readonly progress?: string };
/** Explicit pre-dispatch deferral (such as HTTP 429 rate/concurrency limits) before any remote receipt exists. */
export type BackendDeferred = { readonly status: "deferred"; readonly retryAfterMs: number; readonly progress?: string };
export type BackendFailure = { readonly status: "failed"; readonly failure: InvocationFailure; readonly receipt?: BackendReceipt };
export type BackendCancelled = { readonly status: "cancelled" };
export type BackendSubmission =
  | BackendFailure
  | BackendDeferred
  | (BackendPending & { readonly receipt: BackendReceipt })
  | { readonly status: "ready"; readonly receipt: BackendReceipt };
export type BackendPoll = BackendPending | BackendFailure | BackendCancelled | { readonly status: "ready" };

export type BackendOutputWriter = {
  /** Stream a resource into this attempt. Await every write before returning the outputs. */
  writeResource(output: string, name: string, source: ExecutionResourceSource): Promise<PublicationResource>;
};

export type BackendCollectionContext<Request extends JsonValue = JsonValue> =
  BackendRecoveryContext<Request> & BackendOutputWriter;

export type BackendSubmitContext<Request extends JsonValue = JsonValue> =
  BackendContext<Request> & BackendOutputWriter;

export type BackendDirectContext<Request extends JsonValue = JsonValue> = BackendContext<Request> & BackendOutputWriter & {
  /** Persist a real service receipt when the service offers a result lookup. */
  checkpointReceipt(receipt: BackendReceipt): Promise<void>;
};

export type BackendOutputs = { readonly status: "complete"; readonly values: Readonly<Record<string, JsonValue>> };
export type BackendCollection = BackendPending | BackendFailure | BackendOutputs;

type CapabilityHandlerBase<Request extends JsonValue> = {
  readonly capability: Capability<Request>;
  /** Report live availability and dynamic field restrictions for this capability. */
  support?(signal: AbortSignal): Promise<CapabilitySupport>;
  /** Validate deployment constraints before staging inputs or submitting work. */
  check?(request: Request, inputs: InvocationInputs): void;
  /** Public estimate for an unavailable account quote. It never authorizes submission. */
  reference?(request: Request, inputs: QuoteInputs, signal: AbortSignal): Promise<ReferencePrice | undefined>;
  quote?(request: Request, inputs: QuoteInputs, signal: AbortSignal): Promise<CapabilityQuote>;
};

export type JobCapabilityHandler<Request extends JsonValue = any> = CapabilityHandlerBase<Request> & {
  readonly kind: "job";
  submit(context: BackendSubmitContext<Request>): Promise<BackendSubmission | BackendOutputs>;
  poll(context: BackendRecoveryContext<Request>): Promise<BackendPoll>;
  collect(context: BackendCollectionContext<Request>): Promise<BackendCollection>;
  /** Optional read-only lookup by the durable Invocation id. */
  reconcile?(context: BackendContext<Request>): Promise<BackendSubmission | undefined>;
  /** Cancellation requests must be safe to repeat after the worker restarts. */
  cancel?(context: BackendRecoveryContext<Request>): Promise<"confirmed" | "accepted" | "unsupported" | "too-late" | "failed">;
};

export type DirectCapabilityHandler<Request extends JsonValue = any> = CapabilityHandlerBase<Request> & {
  readonly kind: "direct";
  run(context: BackendDirectContext<Request>): Promise<BackendOutputs | BackendFailure | BackendDeferred>;
  /** Recover the output of a previously accepted request by read-only lookup. */
  recover?(context: BackendRecoveryContext<Request> & BackendOutputWriter): Promise<BackendCollection>;
};

export type CapabilityHandler<Request extends JsonValue = any> =
  JobCapabilityHandler<Request> | DirectCapabilityHandler<Request>;
