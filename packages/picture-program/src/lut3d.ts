export type PictureLut3d = {
  readonly size: number;
  readonly minimum: readonly [number, number, number];
  readonly maximum: readonly [number, number, number];
  /** RGB triplets in .cube order, with red varying fastest. */
  readonly rgb: readonly number[];
};

export const pictureLut3dMaximumSize = 65;

export function assertPictureLut3d(table: PictureLut3d): void {
  if (!Number.isInteger(table.size) || table.size < 2 || table.size > pictureLut3dMaximumSize
    || table.minimum.length !== 3 || table.maximum.length !== 3
    || !table.minimum.every((value, channel) => Number.isFinite(value)
      && Number.isFinite(table.maximum[channel]) && value < table.maximum[channel]!)
    || table.rgb.length !== 3 * table.size ** 3 || !table.rgb.every(Number.isFinite)) {
    throw new Error("Picture LUT has an invalid 3D table.");
  }
}

/** Pack large cubes without serializing every Float32 sample as decimal text. */
export function packPictureLut3d(table: PictureLut3d): Omit<PictureLut3d, "rgb"> & { readonly rgb: string } {
  const bytes = new Uint8Array(table.rgb.length * 4);
  const view = new DataView(bytes.buffer);
  table.rgb.forEach((value, index) => view.setFloat32(index * 4, value, true));
  let binary = "";
  for (let start = 0; start < bytes.length; start += 4096) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 4096));
  }
  return { size: table.size, minimum: table.minimum, maximum: table.maximum, rgb: btoa(binary) };
}
