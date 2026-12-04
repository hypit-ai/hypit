import type { CanvasChange, CanvasHistoryState, CanvasSelection, CanvasTransaction, MediaReference } from "@hypit/canvas";
import type {
  CanvasAdoptionRequest, CanvasInvokeRequest, CanvasModel, CanvasObservation, CanvasQuoteRequest, NodeCanvas,
} from "@hypit/canvas/node";
import type { InvocationAddress } from "@hypit/execution";
import type {
  ProjectMediaAssetEdit,
  ProjectMediaLibraryEdit,
  ProjectMediaLibrarySnapshot,
  ProjectMediaPreviewResource,
  ProjectMediaViewRequest,
} from "@hypit/media-asset/service";

export type {
  CanvasAdoptionRequest, CanvasInvokeRequest, CanvasModel, CanvasObservation, CanvasQuoteRequest, CanvasTransaction,
  ProjectMediaAssetEdit, ProjectMediaLibraryEdit, ProjectMediaLibrarySnapshot, ProjectMediaPreviewResource,
};

export const canvasStudioProduct = "hypit.canvas-studio";

export type CanvasLaunch = { readonly document: string };
export type CanvasObservationRequest =
  | { readonly kind: "board" }
  | { readonly kind: "catalog"; readonly refresh?: boolean }
  | { readonly kind: "node" | "history"; readonly node: string }
  | { readonly kind: "connection-models"; readonly node: string; readonly side: "source" | "target" }
  | { readonly kind: "model-change"; readonly node: string; readonly model: string };
export type CanvasCancelRequest = { readonly node: string; readonly address: InvocationAddress };
export type CanvasPreviewRequest =
  | { readonly node: string; readonly selection?: CanvasSelection }
  | { readonly media: MediaReference };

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

export type CanvasMediaSourcePreviewRequest = Extract<ProjectMediaViewRequest, { readonly kind: "media.source-preview" }>;
export type CanvasMediaSourcePreviewResponse = {
  readonly blocks: readonly ProjectMediaPreviewResource[];
};

export type CanvasCommandReceipt = Awaited<ReturnType<NodeCanvas["transact"]>>;
export type CanvasHistoryReceipt = Awaited<ReturnType<NodeCanvas["undo"]>>;
export type { CanvasChange, CanvasHistoryState };
export type CanvasQuoteReceipt = Awaited<ReturnType<NodeCanvas["quote"]>>;
export type CanvasInvokeReceipt = Awaited<ReturnType<NodeCanvas["invoke"]>>;
export type CanvasAdoptionReceipt = Awaited<ReturnType<NodeCanvas["adopt"]>>;
export type CanvasCancelReceipt = Awaited<ReturnType<NodeCanvas["cancel"]>>;
export type CanvasPreviewReceipt = { readonly token: string; readonly mediaType: string };
export type CanvasStudioEvent =
  | ({ readonly kind: "canvas" } & CanvasChange)
  | { readonly kind: "media" }
  | { readonly kind: "media-library" };
