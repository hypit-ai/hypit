import type { CanvasChange, CanvasHistoryState, CanvasSelection, CanvasTransaction, MediaReference } from "../index.js";
import type {
  CanvasAdoptionRequest, CanvasInvokeRequest, CanvasModel, CanvasObservation, CanvasQuoteRequest, NodeCanvas,
} from "../node.js";
import type { InvocationAddress } from "@hypit/execution";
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

export type CanvasLaunch = { readonly document: string };
export type CanvasObservationRequest =
  | { readonly kind: "board" }
  | { readonly kind: "catalog"; readonly refresh?: boolean }
  | { readonly kind: "node" | "history"; readonly node: string }
  | { readonly kind: "histories"; readonly nodes: readonly string[] }
  | { readonly kind: "connection-models"; readonly node: string; readonly side: "source" | "target" }
  | { readonly kind: "model-change"; readonly node: string; readonly model: string };
export type CanvasCancelRequest = { readonly node: string; readonly address: InvocationAddress };

export type CanvasMediaVariant = "poster" | "original";

export type CanvasMediaQuery =
  | { readonly kind: "media"; readonly path: string; readonly version?: string; readonly variant: CanvasMediaVariant }
  | { readonly kind: "output"; readonly node: string; readonly selection: CanvasSelection; readonly version?: string; readonly variant: CanvasMediaVariant };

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

export type CanvasCommandReceipt = Awaited<ReturnType<NodeCanvas["transact"]>>;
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
