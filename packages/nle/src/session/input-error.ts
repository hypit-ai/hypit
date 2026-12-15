import type { ErrorCategory } from "@hypit/project";

export class NleOperationError extends Error {
  constructor(
    readonly category: ErrorCategory, readonly code: string, message: string,
    readonly subject: Readonly<Record<string, string>> = {},
  ) { super(message); }

  atStep(index: number, kind: unknown): NleOperationError {
    return new NleOperationError(this.category, this.code, this.message, {
      ...this.subject, step: String(index), ...(typeof kind === "string" ? { kind } : {}),
      pointer: `/operations/${index}${this.subject.pointer ?? ""}`,
    });
  }
}

export function inputField(name: string): string {
  return "/" + name.replaceAll("~", "~0").replaceAll("/", "~1");
}
