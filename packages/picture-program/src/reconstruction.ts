export type PictureReconstruction =
  | { readonly kind: "nearest" }
  | { readonly kind: "frame-blend" };

export function assertPictureReconstruction(value: PictureReconstruction): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || (value.kind !== "nearest" && value.kind !== "frame-blend") || Object.keys(value).length !== 1) {
    throw new Error("Picture reconstruction is invalid.");
  }
}
