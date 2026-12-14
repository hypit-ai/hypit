import type { NleDraftEdit, NleDraftRequest, NleEditingSurfaceCommand, NleInspectorTarget } from "@hypit/nle/surface";
import type { PictureNodeOverride } from "@hypit/picture-program";
import type { NleStudioDraftResponse, NleStudioOperationReceipt, NleStudioPreviewProjection } from "@hypit/nle/session/protocol";
import type { NleSessionClient } from "./api.js";

function inspectorTargetKey(target: NleInspectorTarget): readonly string[] {
  switch (target.kind) {
    case "item":
      return [target.kind, target.item];
    case "transition":
      return [target.kind, target.transition];
    case "track":
      return [target.kind, target.track, target.process];
    case "bus":
      return [target.kind, target.bus, target.process];
    default: {
      const unreachable: never = target;
      throw new Error(`Unhandled NLE Inspector target kind: ${String((unreachable as { kind?: unknown }).kind)}.`);
    }
  }
}

function target(edit: NleDraftEdit): string {
  switch (edit.kind) {
    case "project.transact":
      return JSON.stringify([edit.kind]);
    case "inspector.edit":
      return JSON.stringify([edit.kind, edit.item, edit.section, edit.field]);
    case "inspector.invoke":
      return JSON.stringify([edit.kind, inspectorTargetKey(edit.target), edit.section, edit.collection, edit.row, edit.action]);
    case "inspector.list":
      return JSON.stringify([edit.kind, inspectorTargetKey(edit.target), edit.section, edit.collection]);
    case "inspector.curve":
      return JSON.stringify([edit.kind, inspectorTargetKey(edit.target), edit.section, edit.curve]);
    case "inspector.wheel":
      return JSON.stringify([edit.kind, inspectorTargetKey(edit.target), edit.section]);
    case "transition-inspector.edit":
      return JSON.stringify([edit.kind, edit.transition, edit.section, edit.field]);
    case "track-inspector.edit":
      return JSON.stringify([edit.kind, edit.track, edit.process, edit.section, edit.field]);
    case "audio-mix-inspector.edit":
      return JSON.stringify([edit.kind, edit.bus, edit.process, edit.section, edit.field]);
    case "spatial.edit":
      return JSON.stringify([edit.kind, edit.item, edit.edit.kind]);
    default: {
      const unreachable: never = edit;
      throw new Error(`Unhandled NLE draft edit kind: ${String((unreachable as { kind?: unknown }).kind)}.`);
    }
  }
}
type Draft = { id: string; target: string; sequence: number; base: number; begin: Promise<void>;
  pending?: NleDraftEdit; running?: Promise<void>; sealed: boolean; promoted: boolean };

/** Transport-only coalescing. Candidate documents and validation live in NLE. */
export class NleDraftClient {
  #draft: Draft | undefined;
  #barrier: Promise<unknown> = Promise.resolve();
  #pendingCommit: Promise<{ readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }> | undefined;
  readonly #owned = new Set<string>();
  constructor(
    private readonly client: NleSessionClient,
    readonly revision: () => number,
    readonly present: (preview: NleStudioPreviewProjection) => void,
    readonly error: (error: unknown) => void,
    readonly onLiveOverrides?: (generation: string, overrides: readonly PictureNodeOverride[]) => boolean,
  ) {}

  #send(value: NleDraftRequest): Promise<NleStudioDraftResponse> {
    return this.client.request<NleStudioDraftResponse>("api/draft", value);
  }

  #track(id: string): void {
    this.#owned.delete(id);
    this.#owned.add(id);
    while (this.#owned.size > 64) this.#owned.delete(this.#owned.keys().next().value!);
  }

  owns(id: string | undefined): boolean {
    return id !== undefined && this.#owned.has(id);
  }

  #open(edit: NleDraftEdit, revision?: number): Draft {
    const key = target(edit);
    if (this.#draft?.target === key && !this.#draft.sealed) return this.#draft;
    const ownCommit = revision === undefined ? this.#pendingCommit : undefined;
    const requestedRevision = revision ?? this.revision();
    this.cancel();
    const id = crypto.randomUUID();
    this.#track(id);
    const draft: Draft = { id, target: key, sequence: 0, base: -1, sealed: false, promoted: false,
      begin: Promise.resolve() };
    draft.begin = this.#barrier.then(async () => {
      draft.base = ownCommit === undefined ? requestedRevision : (await ownCommit).receipt.status.projectRevision;
      await this.#send({ kind: "begin", id: draft.id, expectedProjectRevision: draft.base });
    });
    this.#draft = draft;
    return draft;
  }

  preview(edit: NleDraftEdit): void {
    const draft = this.#open(edit);
    draft.pending = structuredClone(edit);
    const pump = () => {
      if (draft.running !== undefined) return;
      draft.running = (async () => {
        await draft.begin;
        while (!draft.sealed && draft.pending !== undefined) {
          const edit = draft.pending; delete draft.pending;
          const sequence = ++draft.sequence;
          try {
            const result = await this.#send({ kind: "replace", id: draft.id, sequence, edits: [edit] });
            if (this.#draft !== draft || draft.sealed) continue;
            if (result.liveOverrides !== undefined
              && this.onLiveOverrides?.(result.liveOverrides.generation, result.liveOverrides.overrides)) {
              continue;
            }
            // Tier 1 structural/text drafts coalesce while input is still streaming (promote once on initial activation).
            if (!draft.promoted || draft.pending === undefined) {
              draft.promoted = true;
              this.present(result.preview);
            }
          } catch (error) {
            if (this.#draft === draft && !draft.sealed && draft.pending === undefined) this.error(error);
          }
        }
      })().catch(error => {
        delete draft.pending;
        if (this.#draft === draft && !draft.sealed) {
          draft.sealed = true;
          this.#draft = undefined;
          this.#barrier = this.#send({ kind: "cancel", id: draft.id }).catch(() => undefined);
          this.error(error);
        }
      }).finally(() => {
        delete draft.running;
        if (!draft.sealed && draft.pending !== undefined) pump();
      });
    };
    pump();
  }

  cancel(edit?: NleDraftEdit): void {
    const draft = this.#draft;
    if (draft === undefined || edit !== undefined && target(edit) !== draft.target) return;
    this.#draft = undefined; draft.sealed = true; delete draft.pending;
    const cancel = draft.begin.then(() => this.#send({ kind: "cancel", id: draft.id })).then(result => {
      if (this.#draft !== undefined) return;
      if (result.liveOverrides !== undefined
        && this.onLiveOverrides?.(result.liveOverrides.generation, result.liveOverrides.overrides)) {
        return;
      }
      this.present(result.preview);
    });
    this.#barrier = cancel.catch(error => this.error(error));
  }

  async discardUnclaimed(id: string): Promise<void> {
    if (this.#draft !== undefined) return;
    this.#track(id);
    const operation = this.#barrier.then(() => this.#send({ kind: "cancel", id }));
    this.#barrier = operation.catch(error => this.error(error));
    const result = await operation;
    this.present(result.preview);
  }

  async commit(command: NleEditingSurfaceCommand): Promise<{
    readonly receipt: NleStudioOperationReceipt;
    readonly preview?: NleStudioPreviewProjection;
  }> {
    if (command.kind === "project.undo" || command.kind === "project.redo") {
      this.cancel(); await this.#barrier;
      return { receipt: await this.client.sendCommand(command) };
    }
    const { expectedProjectRevision: _revision, ...edit } = command;
    const key = target(edit);
    if (this.#draft?.target !== key || this.#draft.sealed) {
      this.cancel(); await this.#barrier;
      return { receipt: await this.client.sendCommand(command) };
    }
    const draft = this.#draft;
    draft.sealed = true; delete draft.pending; this.#draft = undefined;
    const operation = (async () => {
      await draft.begin;
      const request: NleDraftRequest = { kind: "commit", id: draft.id, sequence: ++draft.sequence,
        edits: [edit], operationId: crypto.randomUUID() };
      const result = await this.#send(request).catch(error => {
        // A lost HTTP response may follow a successful commit. Retry the identical operation.
        if (error instanceof TypeError) return this.#send(request);
        throw error;
      });
      if (result.receipt === undefined) throw new Error("NLE draft commit returned no receipt.");
      if (this.#draft === undefined) {
        if (!result.receipt.projectChanged && result.preview.state === "available"
          && result.preview.programme !== undefined) {
          this.onLiveOverrides?.(result.preview.programme.generation, []);
        }
        this.present(result.preview);
      }
      return { receipt: result.receipt, preview: result.preview };
    })();
    this.#pendingCommit = operation;
    this.#barrier = operation.catch(async () => {
      await this.#send({ kind: "cancel", id: draft.id }).catch(() => undefined);
    }).finally(() => { if (this.#pendingCommit === operation) this.#pendingCommit = undefined; });
    return await operation;
  }
}
