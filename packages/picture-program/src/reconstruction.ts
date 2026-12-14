export type HtmlPictureReconstruction =
  | { readonly kind: "nearest" }
  | { readonly kind: "frame-blend" };

export function assertHtmlPictureReconstruction(value: HtmlPictureReconstruction): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || (value.kind !== "nearest" && value.kind !== "frame-blend") || Object.keys(value).length !== 1) {
    throw new Error("HTML Picture reconstruction is invalid.");
  }
}
