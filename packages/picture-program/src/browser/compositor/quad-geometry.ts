import type { PictureRect } from "../../picture-space.js";
import { mat4Multiply, mat4Ortho, type Mat4 } from "../../space-math.js";
import type { BlitBlendMode, CompositorBackendKind, MutableCompositorRenderStats } from "./backend-contract.js";
import { needsUndoBt709Apple, type BackendPolicyPlatform } from "../../backend-policy.js";

/**
 * Single authoritative owner of backend-agnostic blit/pack uniform packing,
 * perspective edge-AA Jacobian padding, RGBA straight-alpha unpremultiplication,
 * external media dimension probing, and compositor render stats lifecycle.
 *
 * Shared identically by both WebGPU and WebGL 2 backends.
 */

export type PackBlitQuadInput = {
  readonly targetRegion: PictureRect;
  readonly targetW: number;
  readonly targetH: number;
  readonly quadRect: PictureRect;
  readonly worldMatrix: Mat4;
  readonly opacity: number;
  readonly clipRect: PictureRect | null;
  readonly clipRadius: number;
  readonly blendMode: BlitBlendMode;
  readonly uvRect: readonly [number, number, number, number] | null;
  readonly uvRot: number;
  readonly externalSource: VideoFrame | null;
  readonly backendKind: CompositorBackendKind;
  readonly platform: BackendPolicyPlatform;
};

/** Pack the 36-float `BlitUniforms` buffer (MVP, quad/UV/clip rects, Apple BT.709 undo, Jacobian edge-AA padding). */
export function packBlitQuadUniforms(out: Float32Array, input: PackBlitQuadInput): void {
  const {
    targetRegion,
    targetW,
    targetH,
    quadRect,
    worldMatrix,
    opacity,
    clipRect,
    clipRadius,
    blendMode,
    uvRect,
    uvRot,
    externalSource,
    backendKind,
    platform,
  } = input;

  const ortho = mat4Ortho(targetRegion.x, targetRegion.y, targetRegion.width, targetRegion.height);
  const mvp = mat4Multiply(ortho, worldMatrix);
  for (let i = 0; i < 16; i += 1) out[i] = mvp[i]!;
  out[16] = quadRect.x;
  out[17] = quadRect.y;
  out[18] = quadRect.width;
  out[19] = quadRect.height;
  if (uvRect) {
    out[20] = uvRect[0];
    out[21] = uvRect[1];
    out[22] = uvRect[2];
    out[23] = uvRect[3];
  } else {
    out[20] = 0;
    out[21] = 0;
    out[22] = 1;
    out[23] = 1;
  }
  if (clipRect) {
    out[24] = clipRect.x;
    out[25] = clipRect.y;
    out[26] = clipRect.x + clipRect.width;
    out[27] = clipRect.y + clipRect.height;
  } else {
    out[24] = 0;
    out[25] = 0;
    out[26] = 0;
    out[27] = 0;
  }
  out[28] = opacity;
  out[29] = uvRot || 0;
  out[30] = clipRect ? 1 : 0;
  out[31] = externalSource !== null && needsUndoBt709Apple(externalSource, backendKind, platform) ? 1 : 0;

  const isAxisAlignedOrFlip = Math.abs(worldMatrix[1]!) < 1e-6 && Math.abs(worldMatrix[2]!) < 1e-6 && Math.abs(worldMatrix[3]!) < 1e-6
    && Math.abs(worldMatrix[4]!) < 1e-6 && Math.abs(worldMatrix[6]!) < 1e-6 && Math.abs(worldMatrix[7]!) < 1e-6
    && Math.abs(worldMatrix[15]! - 1) < 1e-6;
  let padX = 0;
  let padY = 0;
  let edgeAa = 0;
  if (blendMode !== "none" && !isAxisAlignedOrFlip && quadRect.width > 0 && quadRect.height > 0) {
    const qx0 = quadRect.x;
    const qy0 = quadRect.y;
    const qx1 = qx0 + quadRect.width;
    const qy1 = qy0 + quadRect.height;
    const halfW = targetW * 0.5;
    const halfH = targetH * 0.5;
    let minScaleX = Infinity;
    let minScaleY = Infinity;
    let minW = Infinity;
    const corners: readonly (readonly [number, number])[] = [
      [qx0, qy0],
      [qx1, qy0],
      [qx1, qy1],
      [qx0, qy1],
    ];
    for (let i = 0; i < 4; i += 1) {
      const lx = corners[i]![0];
      const ly = corners[i]![1];
      const cx = mvp[0]! * lx + mvp[4]! * ly + mvp[12]!;
      const cy = mvp[1]! * lx + mvp[5]! * ly + mvp[13]!;
      const cw = mvp[3]! * lx + mvp[7]! * ly + mvp[15]!;
      if (cw < minW) minW = cw;
      if (!(cw > 1e-3)) continue;
      const invW2 = 1 / (cw * cw);
      const dxdx = (mvp[0]! * cw - cx * mvp[3]!) * invW2 * halfW;
      const dydx = (mvp[1]! * cw - cy * mvp[3]!) * invW2 * halfH;
      const dxdy = (mvp[4]! * cw - cx * mvp[7]!) * invW2 * halfW;
      const dydy = (mvp[5]! * cw - cy * mvp[7]!) * invW2 * halfH;
      const sx = Math.hypot(dxdx, dydx);
      const sy = Math.hypot(dxdy, dydy);
      if (sx > 1e-5 && sx < minScaleX) minScaleX = sx;
      if (sy > 1e-5 && sy < minScaleY) minScaleY = sy;
    }
    if (minW > 0.05 && Number.isFinite(minScaleX) && Number.isFinite(minScaleY)) {
      const rawPadX = Math.min(quadRect.width * 0.1, 1.5 / minScaleX);
      const rawPadY = Math.min(quadRect.height * 0.1, 1.5 / minScaleY);
      const maxDw = Math.abs(mvp[3]!) * rawPadX + Math.abs(mvp[7]!) * rawPadY;
      if (minW - maxDw > 0.02) {
        padX = rawPadX;
        padY = rawPadY;
        edgeAa = 1;
      }
    }
  }
  out[32] = clipRect && clipRadius > 0 ? clipRadius : 0;
  out[33] = padX;
  out[34] = padY;
  out[35] = edgeAa;
}

/** Pack the 8-float internal pack-pass uniform buffer. */
export function packInternalPackUniforms(
  out: Float32Array,
  bgRgba: readonly [number, number, number, number],
  alphaMode: number,
  encodeSrgb: boolean,
  displayTransform: number,
  ditherStep: number,
): void {
  out[0] = bgRgba[0];
  out[1] = bgRgba[1];
  out[2] = bgRgba[2];
  out[3] = bgRgba[3];
  out[4] = alphaMode;
  out[5] = encodeSrgb ? 1 : 0;
  out[6] = displayTransform;
  out[7] = ditherStep;
}

/** Pack the 36-float identity video-norm uniform buffer for `materializeExternalToSurface8`. */
export function packExternalMaterializeUniforms(
  out: Float32Array,
  uvRot: number | undefined,
  externalSource: unknown,
  backendKind: CompositorBackendKind,
  platform: BackendPolicyPlatform,
): void {
  const rotDeg = uvRot === 1 ? 90 : uvRot === 2 ? 180 : uvRot === 3 ? 270 : 0;
  out.fill(0);
  out[0] = 1; out[5] = 1; out[10] = 1;
  out[16] = 1; out[21] = 1; out[26] = 1;
  out[28] = rotDeg;
  out[31] = 1;
  out[32] = needsUndoBt709Apple(externalSource, backendKind, platform) ? 1 : 0;
}

/** Unpremultiply tightly packed RGBA8 pixels in-place (for 2D canvas straight-alpha readback presentation). */
export function unpremultiplyRgbaBytesInPlace(out: Uint8ClampedArray | Uint8Array): void {
  for (let i = 0; i < out.length; i += 4) {
    const a = out[i + 3]!;
    if (a === 0) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
    } else if (a < 255) {
      const inv = 255 / a;
      out[i] = Math.min(255, Math.round(out[i]! * inv));
      out[i + 1] = Math.min(255, Math.round(out[i + 1]! * inv));
      out[i + 2] = Math.min(255, Math.round(out[i + 2]! * inv));
    }
  }
}

/** Copy strided RGBA8 rows into a tightly packed ImageData buffer, optionally unpremultiplying straight alpha. */
export function copyStridedRgbaToImageData(
  src: Uint8Array,
  bytesPerRow: number,
  width: number,
  height: number,
  dst: Uint8ClampedArray,
  unpremultiply: boolean,
): void {
  const rowBytes = width * 4;
  for (let y = 0; y < height; y += 1) {
    dst.set(src.subarray(y * bytesPerRow, y * bytesPerRow + rowBytes), y * rowBytes);
  }
  if (unpremultiply) unpremultiplyRgbaBytesInPlace(dst);
}

/** Extract display/coded/natural dimensions from any `CanvasImageSource` or `VideoFrame`. */
export function extractMediaSourceDimensions(source: unknown): { readonly width: number; readonly height: number } {
  const s = source as {
    readonly displayWidth?: number;
    readonly codedWidth?: number;
    readonly videoWidth?: number;
    readonly naturalWidth?: number;
    readonly width?: number;
    readonly displayHeight?: number;
    readonly codedHeight?: number;
    readonly videoHeight?: number;
    readonly naturalHeight?: number;
    readonly height?: number;
  } | null | undefined;
  return {
    width: s?.displayWidth || s?.codedWidth || s?.videoWidth || s?.naturalWidth || s?.width || 0,
    height: s?.displayHeight || s?.codedHeight || s?.videoHeight || s?.naturalHeight || s?.height || 0,
  };
}

export function createCompositorRenderStats(): MutableCompositorRenderStats {
  return {
    leafRasterizations: 0,
    float16Surfaces: 0,
    canvasInputCpuReadbacks: 0,
    temporalShutterFastDraws: 0,
    temporalShutterBypassed: 0,
    temporalInvariantHits: 0,
    space3dFastDraws: 0,
    space3dBspDraws: 0,
    fusedColorTransferPasses: 0,
    fusedClearPasses: 0,
    directSurfaceHandoffs: 0,
    builtinEvaluatorCalls: 0,
  };
}

export function resetCompositorRenderStats(stats: MutableCompositorRenderStats): void {
  stats.leafRasterizations = 0;
  stats.float16Surfaces = 0;
  stats.canvasInputCpuReadbacks = 0;
  stats.temporalShutterFastDraws = 0;
  stats.temporalShutterBypassed = 0;
  stats.temporalInvariantHits = 0;
  stats.space3dFastDraws = 0;
  stats.space3dBspDraws = 0;
  stats.fusedColorTransferPasses = 0;
  stats.fusedClearPasses = 0;
  stats.directSurfaceHandoffs = 0;
  stats.builtinEvaluatorCalls = 0;
}
