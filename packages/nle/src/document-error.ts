import { HypitError } from "@hypit/project";

/** Structural, syntax, or binding failure while reading or validating an NLE project document. */
export class NleDocumentError extends HypitError {
  constructor(message: string, options?: { readonly code?: string; readonly cause?: unknown }) {
    super("invalid-request", options?.code ?? "invalid-document", message, options);
  }
}
