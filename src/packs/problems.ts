import type { PackProblem } from "@hypit/application";

export const maxProblems = 200;
export const maxMessageLength = 500;

/** Collects everything that is wrong with a Pack, each thing once. */
export class PackProblemList {
  readonly #problems = new Map<string, PackProblem>();

  /** `path` locates the problem in the file: a field such as `cards[0].title`, or `line 12`. */
  add(file: string, path: string, message: string): void {
    const text = message.trim().slice(0, maxMessageLength);
    const key = JSON.stringify([file, path, text]);
    if (!this.#problems.has(key)) this.#problems.set(key, { file, path, message: text });
  }

  addAll(problems: readonly PackProblem[]): void {
    for (const { file, path, message } of problems) this.add(file, path, message);
  }

  list(): readonly PackProblem[] {
    const all = [...this.#problems.values()];
    if (all.length <= maxProblems) return all;
    const shown = all.slice(0, maxProblems - 1);
    return [...shown, { file: "", path: "", message: `${all.length - shown.length} more problems are not listed. Fix these first.` }];
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
