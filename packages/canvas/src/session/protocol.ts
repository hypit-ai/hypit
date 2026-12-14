import type { InvocationAddress, JsonValue } from "@hypit/execution";
import type {
  CanvasChange, CanvasCurrent, CanvasHistoryState, CanvasMedia, CanvasPlacement, CanvasSelection, CanvasSource, CanvasTransaction,
  CanvasValue, CanvasWire, MediaReference,
} from "../index.js";
import type {
  CanvasAdoptionRequest, CanvasInvokeRequest, CanvasModel, CanvasObservation, CanvasQuoteRequest, NodeCanvas,
} from "../node.js";
import type {
  ProjectMediaAssetEdit,
  ProjectMediaLibraryEdit,
  ProjectMediaLibrarySnapshot,
} from "@hypit/media/asset/service";

export type {
  CanvasAdoptionRequest, CanvasInvokeRequest, CanvasModel, CanvasObservation, CanvasQuoteRequest, CanvasTransaction,
  ProjectMediaAssetEdit, ProjectMediaLibraryEdit, ProjectMediaLibrarySnapshot,
};

export const canvasStudioProduct = "hypit.canvas-studio";

export type CanvasObservationRequest =
  | { readonly kind: "board" }
  | { readonly kind: "catalog"; readonly refresh?: boolean }
  | { readonly kind: "node" | "history"; readonly node: string }
  | { readonly kind: "histories"; readonly nodes: readonly string[] }
  | { readonly kind: "connection-models"; readonly node: string; readonly side: "source" | "target" }
  | { readonly kind: "model-change"; readonly node: string; readonly model: string };

export type CanvasMediaVariant = "poster" | "original";

export type CanvasOutputQuery = {
  readonly node: string;
  readonly selection: CanvasSelection;
  readonly version?: string;
  readonly variant: CanvasMediaVariant;
};

export type CanvasMediaLibraryProjection =
  | ({ readonly state: "available" } & ProjectMediaLibrarySnapshot)
  | { readonly state: "invalid"; readonly diagnostic: string };

export type CanvasStudioCatalog = Extract<CanvasObservation, { readonly kind: "catalog" }> & {
  readonly mediaLibrary: CanvasMediaLibraryProjection;
  readonly derivedViews: boolean;
  readonly removeAssets: boolean;
};

export type CanvasStudioObservation =
  | Exclude<CanvasObservation, { readonly kind: "catalog" }>
  | CanvasStudioCatalog;

export type CanvasNodeCreateSpec =
  | { readonly kind: "media"; readonly media: MediaReference; readonly name?: string }
  | { readonly kind: "recipe"; readonly media: CanvasMedia; readonly model: string; readonly mode?: string; readonly name?: string };

export type CanvasNodeCreateConnection =
  | { readonly source: string; readonly sourceHandle: string; readonly targetHandle: string }
  | { readonly target: string; readonly targetHandle: string; readonly sourceHandle: string };

export type CanvasReferenceReplacement = {
  readonly from: CanvasSource;
  readonly to: CanvasSource;
};

export type CanvasResourceMutation =
  | { readonly action: "set"; readonly value: CanvasValue; readonly index?: number }
  | { readonly action: "append"; readonly items: readonly CanvasValue[] }
  | { readonly action: "replace-all"; readonly items: readonly CanvasValue[] }
  | { readonly action: "remove"; readonly index: number }
  | { readonly action: "reorder"; readonly from: number; readonly to: number }
  | { readonly action: "clear" };

type CanvasOperationBase = { readonly expectedRevision?: string };

export type CanvasStudioOperation = CanvasOperationBase & (
  | {
      readonly kind: "node.create";
      readonly node: CanvasNodeCreateSpec;
      readonly placement: CanvasPlacement;
      readonly connect?: CanvasNodeCreateConnection;
    }
  | {
      readonly kind: "node.create-batch";
      readonly items: readonly { readonly node: CanvasNodeCreateSpec; readonly placement: CanvasPlacement }[];
    }
  | {
      readonly kind: "node.duplicate";
      readonly nodes: readonly string[];
      readonly offset: { readonly x: number; readonly y: number };
    }
  | {
      readonly kind: "node.remove";
      readonly nodes: readonly string[];
      readonly replacements?: readonly CanvasReferenceReplacement[];
      readonly onlyReplace?: boolean;
    }
  | { readonly kind: "node.rename"; readonly node: string; readonly name?: string }
  | {
      readonly kind: "node.move-batch";
      readonly moves: readonly { readonly node: string; readonly x: number; readonly y: number }[];
    }
  | { readonly kind: "node.resize"; readonly node: string; readonly width?: number; readonly height?: number }
  | { readonly kind: "node.set-model"; readonly node: string; readonly model: string }
  | { readonly kind: "node.set-media"; readonly node: string; readonly media: MediaReference }
  | {
      readonly kind: "wire.connect";
      readonly source: string;
      readonly sourceHandle: string;
      readonly target: string;
      readonly targetHandle: string;
    }
  | { readonly kind: "wire.disconnect"; readonly wire: CanvasWire }
  | { readonly kind: "input.set-value"; readonly node: string; readonly input: string; readonly value?: JsonValue }
  | { readonly kind: "input.set-resource"; readonly node: string; readonly input: string; readonly mutation: CanvasResourceMutation }
  | { readonly kind: "result.select"; readonly node: string; readonly selection: CanvasSelection }
  | { readonly kind: "result.follow"; readonly node: string; readonly address: InvocationAddress }
  | { readonly kind: "result.detach"; readonly node: string; readonly address: InvocationAddress }
  | { readonly kind: "result.clear"; readonly node: string }
);

export type CanvasStudioOperationReceipt = Awaited<ReturnType<NodeCanvas["transact"]>> & {
  readonly ids?: readonly string[];
};

export type CanvasStudioApplyRequest =
  | CanvasStudioOperation
  | readonly CanvasStudioOperation[]
  | {
      readonly expectedRevision?: string;
      readonly operations: readonly CanvasStudioOperation[];
    };

export type CanvasStudioApplyStepResult = {
  readonly index: number;
  readonly kind: CanvasStudioOperation["kind"];
  readonly commands: number;
  readonly ids?: readonly string[];
};

export type CanvasStudioApplyResponse = {
  readonly baseRevision: string;
  readonly revision: string;
  readonly nodes: readonly string[];
  readonly commandCount: number;
  readonly steps: readonly CanvasStudioApplyStepResult[];
  readonly ids: readonly string[];
};

type CanvasHistoryObservation = Extract<CanvasObservation, { readonly kind: "history" }>;

export type CanvasWaitReceipt = {
  readonly revision: string;
  readonly node: string;
  readonly waited?: InvocationAddress;
  readonly current?: CanvasCurrent;
  readonly runs: CanvasHistoryObservation["runs"];
  readonly files: CanvasHistoryObservation["files"];
};

export type CanvasHistoryReceipt = Awaited<ReturnType<NodeCanvas["undo"]>>;
export type { CanvasChange, CanvasHistoryState };
export type CanvasQuoteReceipt = Awaited<ReturnType<NodeCanvas["quote"]>>;
export type CanvasInvokeReceipt = Awaited<ReturnType<NodeCanvas["invoke"]>>;
export type CanvasAdoptionReceipt = Awaited<ReturnType<NodeCanvas["adopt"]>>;
export type CanvasCancelReceipt = Awaited<ReturnType<NodeCanvas["cancel"]>>;
export type CanvasStudioEvent =
  | ({ readonly kind: "canvas" } & CanvasChange)
  | { readonly kind: "media" }
  | { readonly kind: "media-library" };
