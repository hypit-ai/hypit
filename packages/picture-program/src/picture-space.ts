/** Picture coordinates are independent of raster pixels and NLE placement. */
export type HtmlPictureRect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

/** Column-major CSS matrix3d, applied to the input's z=0 plane. */
export type HtmlPictureSpatialState = {
  readonly transform?: readonly number[];
  /** Decorations may add pixels in the stable reference frame. */
  readonly includeReference?: boolean;
  readonly outset?: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly clip?: "reference" | HtmlPictureRect;
  /** Optional rounded corner radius (in local pixels) applied to the reference clip box in the blit pass. */
  readonly clipRadius?: number;
};

/** A visual either declares a constant operation or returns one from render(). */
export type HtmlPictureSpatialEffect = HtmlPictureSpatialState | "render";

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
  if (value.clip !== undefined && value.clip !== "reference") {
    if (value.clip === null || typeof value.clip !== "object" || Array.isArray(value.clip)
      || ![value.clip.x, value.clip.y, value.clip.width, value.clip.height].every(Number.isFinite)
      || value.clip.width < 0 || value.clip.height < 0) {
      throw new Error("Invalid Picture spatial clip.");
    }
  }
  if (value.clipRadius !== undefined && (typeof value.clipRadius !== "number" || !Number.isFinite(value.clipRadius) || value.clipRadius < 0)) {
    throw new Error("Picture spatial clipRadius must be a finite nonnegative length.");
  }
}
