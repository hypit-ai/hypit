/** Picture coordinates are independent of raster pixels and NLE placement. */
export type HtmlPictureRect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

/** Column-major CSS matrix3d, applied to the input's z=0 plane. */
export type HtmlPictureSpatialState = {
  readonly transform?: readonly number[];
  /** Decorations may add pixels in the stable reference frame. */
  readonly includeReference?: boolean;
  readonly outset?: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly clip?: "reference";
  /** Optional rounded corner radius (in local pixels) applied to the reference clip box in the blit pass. */
  readonly clipRadius?: number;
};

/** A visual either declares a constant operation or returns one from render(). */
export type HtmlPictureSpatialEffect = HtmlPictureSpatialState | "render";

/** Execution-only support graph. All inputs use stable HTML element addresses. */
export type HtmlPictureGeometry = {
  readonly reference: HtmlPictureRect;
} & (
  | { readonly kind: "leaf" }
  | { readonly kind: "union" | "intersection"; readonly inputs: readonly string[] }
  | { readonly kind: "crop"; readonly input: string; readonly rect: HtmlPictureRect }
  | { readonly kind: "map"; readonly input: string; readonly matrix: readonly number[] }
  | { readonly kind: "effect"; readonly inputs: readonly string[]; readonly spatial?: HtmlPictureSpatialEffect }
);

export function assertHtmlPictureSpatialState(value: HtmlPictureSpatialState): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !["transform", "outset", "clip", "clipRadius", "includeReference"].includes(key))) throw new Error("Invalid Picture spatial state.");
  if (value.includeReference !== undefined && typeof value.includeReference !== "boolean") throw new Error("Invalid Picture reference inclusion.");
  if (value.transform !== undefined && (!Array.isArray(value.transform) || value.transform.length !== 16
    || !value.transform.every(Number.isFinite))) throw new Error("Picture transform requires 16 finite column-major coefficients.");
  if (value.outset !== undefined && (value.outset === null || typeof value.outset !== "object"
    || Object.keys(value.outset).sort().join() !== "bottom,left,right,top"
    || !Object.values(value.outset).every(number => typeof number === "number" && Number.isFinite(number) && number >= 0))) {
    throw new Error("Picture outset requires four finite nonnegative lengths.");
  }
  if (value.clip !== undefined && value.clip !== "reference") throw new Error("Invalid Picture spatial clip.");
  if (value.clipRadius !== undefined && (typeof value.clipRadius !== "number" || !Number.isFinite(value.clipRadius) || value.clipRadius < 0)) {
    throw new Error("Picture spatial clipRadius must be a finite nonnegative length.");
  }
}

export function assertHtmlPictureGeometry(value: HtmlPictureGeometry): void {
  const rect = (region: HtmlPictureRect) => {
    if (region === null || typeof region !== "object" || ![region.x, region.y, region.width, region.height].every(Number.isFinite)
      || region.width <= 0 || region.height <= 0) throw new Error("Picture reference and crop rectangles require finite positive extents.");
  };
  if (value === null || typeof value !== "object") throw new Error("Invalid Picture geometry.");
  rect(value.reference);
  if (value.kind === "leaf") return;
  if (value.kind === "crop" || value.kind === "map") {
    if (typeof value.input !== "string" || value.input.length === 0) throw new Error("Picture geometry requires an input address.");
    if (value.kind === "crop") rect(value.rect);
    else assertHtmlPictureSpatialState({ transform: value.matrix });
    return;
  }
  if (!["union", "intersection", "effect"].includes(value.kind) || !Array.isArray(value.inputs) || value.inputs.length === 0
    || value.inputs.some(input => typeof input !== "string" || input.length === 0)) throw new Error("Invalid Picture geometry inputs.");
  if (value.kind === "effect" && value.spatial !== undefined && value.spatial !== "render") assertHtmlPictureSpatialState(value.spatial);
}
