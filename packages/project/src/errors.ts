/**
 * One failure envelope for every owner, Host and Executor. An owner declares the category of its own errors; a Host maps
 * only the category to a transport status.
 */
export const errorCategories = ["invalid-request", "not-found", "conflict", "precondition", "unauthorized", "unavailable", "rejected", "internal"] as const;
export type ErrorCategory = typeof errorCategories[number];

export type HypitErrorEnvelope = {
  readonly category: ErrorCategory;
  readonly code: string;
  readonly owner: string;
  readonly message: string;
  readonly subject?: Readonly<Record<string, string>>;
  readonly retryAfterMs?: number;
};

const httpStatuses: Readonly<Record<ErrorCategory, number>> = {
  "invalid-request": 400, "not-found": 404, conflict: 409, precondition: 409,
  unauthorized: 401, unavailable: 503, rejected: 422, internal: 500,
};
const exitStatuses: Readonly<Record<ErrorCategory, number>> = {
  "invalid-request": 2, "not-found": 3, conflict: 4, precondition: 4, unauthorized: 5, unavailable: 6, rejected: 7, internal: 70,
};

export function errorCategory(value: unknown): ErrorCategory | undefined {
  return typeof value === "string" && (errorCategories as readonly string[]).includes(value) ? value as ErrorCategory : undefined;
}

export function httpStatus(category: ErrorCategory): number { return httpStatuses[category]; }
export function exitStatus(category: ErrorCategory): number { return exitStatuses[category]; }

/** Categorized owner or host failure carrying the fields `hypitError` maps directly to a transport status. */
export class HypitError extends Error {
  readonly category: ErrorCategory;
  readonly code: string;
  readonly subject?: Readonly<Record<string, string>>;
  readonly retryAfterMs?: number;

  constructor(
    category: ErrorCategory,
    code: string,
    message: string,
    options?: {
      readonly subject?: Readonly<Record<string, string>>;
      readonly retryAfterMs?: number;
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.category = category;
    this.code = code;
    if (options?.subject !== undefined) this.subject = options.subject;
    if (options?.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

/** An owner error as its envelope. An error that declares no category is a defect of its owner. */
export function hypitError(error: unknown, owner: string, fallback: ErrorCategory = "internal"): HypitErrorEnvelope {
  const fields = error !== null && typeof error === "object" ? error as {
    code?: unknown; subject?: unknown; retryAfterMs?: unknown; category?: unknown;
  } : {};
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof fields.code === "string" && fields.code.length > 0 ? fields.code : "failed";
  const subject = fields.subject !== null && typeof fields.subject === "object"
    ? Object.fromEntries(Object.entries(fields.subject as Record<string, unknown>)
        .flatMap(([key, value]) => typeof value === "string" ? [[key, value]] : []))
    : undefined;
  return {
    category: errorCategory(fields.category) ?? fallback,
    code,
    owner,
    message,
    ...(subject === undefined || Object.keys(subject).length === 0 ? {} : { subject }),
    ...(typeof fields.retryAfterMs === "number" && fields.retryAfterMs >= 0 ? { retryAfterMs: fields.retryAfterMs } : {}),
  };
}
