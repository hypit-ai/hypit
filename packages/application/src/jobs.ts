import { randomUUID } from "node:crypto";
import type { ApplicationProjectId } from "./types.js";

export type ApplicationJobKind = "export" | "proxy" | "library" | "invocation";
export type ApplicationJobStatus = "running" | "cancelling";

export type ApplicationJobEntry = {
  readonly id: string;
  readonly kind: ApplicationJobKind;
  readonly title: string;
  readonly projectId?: ApplicationProjectId;
  readonly status: ApplicationJobStatus;
  readonly progress?: number;
  readonly startedAt: string;
  readonly cancellable: boolean;
};

export type BeginApplicationJobInput = {
  readonly id?: string;
  readonly kind: ApplicationJobKind;
  readonly title: string;
  readonly projectId?: ApplicationProjectId;
  readonly progress?: number;
  readonly cancel?: () => void | Promise<void>;
};

export type ApplicationJobHandle = {
  readonly id: string;
  update(patch: { readonly title?: string; readonly progress?: number }): void;
  finish(): void;
};

type ActiveJobRecord = {
  readonly id: string;
  readonly kind: ApplicationJobKind;
  title: string;
  readonly projectId?: ApplicationProjectId;
  status: ApplicationJobStatus;
  progress?: number;
  readonly startedAt: string;
  readonly cancel?: () => void | Promise<void>;
};

function clampProgress(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}

/**
 * Lightweight host-scoped registry for active long-running local/background jobs
 * (library downloads, proxy transcodes, exports, invocations).
 * Feeds both live UI/Agent observation and ApplicationHost idle-exit protection.
 */
export class ApplicationJobTracker {
  readonly #jobs = new Map<string, ActiveJobRecord>();
  readonly #listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* Observers cannot veto job updates. */ }
    }
  }

  count(): number {
    return this.#jobs.size;
  }

  hasActive(): boolean {
    return this.#jobs.size > 0;
  }

  observe(): readonly ApplicationJobEntry[] {
    return [...this.#jobs.values()].map(record => ({
      id: record.id,
      kind: record.kind,
      title: record.title,
      ...(record.projectId === undefined ? {} : { projectId: record.projectId }),
      status: record.status,
      ...(record.progress === undefined ? {} : { progress: record.progress }),
      startedAt: record.startedAt,
      cancellable: record.cancel !== undefined,
    }));
  }

  begin(input: BeginApplicationJobInput): ApplicationJobHandle {
    const id = input.id?.trim() || `job-${randomUUID().slice(0, 12)}`;
    const progress = clampProgress(input.progress);
    const record: ActiveJobRecord = {
      id,
      kind: input.kind,
      title: input.title,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      status: "running",
      ...(progress === undefined ? {} : { progress }),
      startedAt: new Date().toISOString(),
      ...(input.cancel === undefined ? {} : { cancel: input.cancel }),
    };
    this.#jobs.set(id, record);
    this.#emit();
    let finished = false;
    return {
      id,
      update: (patch) => {
        if (finished) return;
        const current = this.#jobs.get(id);
        if (current === undefined) return;
        let changed = false;
        if (patch.title !== undefined && patch.title !== current.title) {
          current.title = patch.title;
          changed = true;
        }
        const nextProgress = clampProgress(patch.progress);
        if (nextProgress !== undefined && nextProgress !== current.progress) {
          current.progress = nextProgress;
          changed = true;
        }
        if (changed) this.#emit();
      },
      finish: () => {
        if (finished) return;
        finished = true;
        if (this.#jobs.delete(id)) this.#emit();
      },
    };
  }

  async track<T>(
    input: BeginApplicationJobInput,
    operation: (handle: ApplicationJobHandle) => Promise<T>,
  ): Promise<T> {
    const handle = this.begin(input);
    try {
      return await operation(handle);
    } finally {
      handle.finish();
    }
  }

  async cancel(id: string): Promise<boolean> {
    const record = this.#jobs.get(id);
    if (record === undefined || record.cancel === undefined) return false;
    if (record.status !== "cancelling") {
      record.status = "cancelling";
      this.#emit();
    }
    await Promise.resolve(record.cancel());
    return true;
  }

  clear(): void {
    const hadJobs = this.#jobs.size > 0;
    this.#jobs.clear();
    if (hadJobs) this.#emit();
    this.#listeners.clear();
  }
}

export function createApplicationJobTracker(): ApplicationJobTracker {
  return new ApplicationJobTracker();
}
