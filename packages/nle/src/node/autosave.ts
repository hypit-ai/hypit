import type { ProjectHostContext } from "@hypit/project";
import type { NleSaveStatus, NleProjectService } from "../service.js";
import { NleDocumentConflict, nleProjectOwnerProvider } from "./index.js";

export type NleAutoSaveLease = {
  status(): NleSaveStatus;
  flush(): Promise<void>;
  release(): void;
};

type Writer = {
  users: number;
  status: NleSaveStatus;
  listeners: Set<() => void>;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  unsubscribe: () => void;
  flush: () => Promise<void>;
};
const writers = new WeakMap<NleProjectService, Writer>();

/** An explicit Studio policy lease; one coalescing writer per shared owner document. */
export function acquireNleAutoSave(context: ProjectHostContext, path: string, service: NleProjectService,
  delayMs: number, listener: () => void): NleAutoSaveLease {
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new Error("NLE autosave delay must be non-negative.");
  let writer = writers.get(service);
  if (writer === undefined) {
    const value: Writer = { users: 0, status: { state: "idle" }, listeners: new Set(), unsubscribe: () => {},
      flush: async () => {} };
    const publish = (status: NleSaveStatus) => {
      value.status = status;
      for (const notify of value.listeners) { try { notify(); } catch { /* Observers do not control persistence. */ } }
    };
    value.flush = () => {
      if (value.timer !== undefined) { clearTimeout(value.timer); delete value.timer; }
      if (value.running !== undefined) return value.running;
      value.running = Promise.resolve().then(async () => {
        try {
          while (service.snapshot().dirty) {
            publish({ state: "saving" });
            await nleProjectOwnerProvider.save(context, path, service);
          }
          publish({ state: "idle" });
        } catch (error) {
          publish({ state: "error", conflict: error instanceof NleDocumentConflict,
            message: error instanceof Error ? error.message : String(error) });
          throw error;
        } finally {
          delete value.running;
          if (value.users > 0 && service.snapshot().dirty && value.status.state !== "error") schedule();
        }
      });
      return value.running;
    };
    const schedule = () => {
      if (!service.snapshot().dirty) { if (value.running === undefined) publish({ state: "idle" }); return; }
      if (value.timer !== undefined || value.running !== undefined || value.status.state === "error") return;
      publish({ state: "pending" });
      value.timer = setTimeout(() => { delete value.timer; void value.flush().catch(() => {}); }, delayMs);
    };
    value.unsubscribe = service.subscribe(change => {
      if (change.kind === "reload") publish({ state: "idle" });
      schedule();
    });
    writers.set(service, value);
    writer = value;
    schedule();
  }
  const value = writer;
  value.users++;
  value.listeners.add(listener);
  let released = false;
  return {
    status: () => ({ ...value.status }),
    flush: () => value.flush(),
    release() {
      if (released) return;
      released = true;
      value.listeners.delete(listener);
      if (--value.users !== 0) return;
      if (value.timer !== undefined) clearTimeout(value.timer);
      value.unsubscribe();
      writers.delete(service);
    },
  };
}
