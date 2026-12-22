import type { NleEditingSurfaceCommand } from "./types.js";

type Edit = Exclude<NleEditingSurfaceCommand, { readonly kind: "project.undo" | "project.redo" }>;
/** Complete semantic intent relative to the draft's pinned base; never a DOM or arbitrary JSON patch. */
export type NleDraftEdit = Edit extends infer Command ? Command extends Edit
  ? Omit<Command, "expectedRevision"> : never : never;

export type NleDraftProjection = {
  readonly id: string;
  readonly baseRevision: string;
  readonly sequence: number;
};

export type NleDraftRequest =
  | { readonly kind: "begin"; readonly id: string; readonly expectedRevision: string }
  | { readonly kind: "replace"; readonly id: string; readonly sequence: number; readonly edits: readonly NleDraftEdit[] }
  | { readonly kind: "commit"; readonly id: string; readonly sequence: number; readonly edits: readonly NleDraftEdit[]; readonly operationId: string }
  | { readonly kind: "cancel"; readonly id: string };
