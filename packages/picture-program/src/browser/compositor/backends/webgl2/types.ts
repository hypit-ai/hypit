import type { CompiledCustomShaderHandle, GpuTextureHandle } from "../../gpu-driver.js";

/**
 * WebGL 2 driver-private concrete handle types.
 * Never imported outside `backends/webgl2/`.
 */

export type WebGl2FormatSpec = {
  readonly internalFormat: number;
  readonly glFormat: number;
  readonly glType: number;
  readonly isInteger: boolean;
  readonly bpp: number;
};

export type WebGl2TextureHandle = GpuTextureHandle & {
  readonly raw: WebGLTexture;
  readonly glTarget: number;
  readonly spec: WebGl2FormatSpec;
  readonly filterable: boolean;
  fbo: WebGLFramebuffer | null;
  destroyed: boolean;
};

export type WebGl2ProgramUboBinding = {
  readonly group: number;
  readonly binding: number;
  readonly uboSlot: number;
  readonly minByteSize: number;
};

export type WebGl2ProgramTexBinding = {
  readonly unit: number;
  readonly texGroup: number;
  readonly texBinding: number;
  readonly samplerBinding: number | null;
};

export type WebGl2ProgramHandle = {
  readonly label: string;
  readonly program: WebGLProgram;
  readonly uboBindings: readonly WebGl2ProgramUboBinding[];
  readonly texBindings: readonly WebGl2ProgramTexBinding[];
  destroy(): void;
};

export type WebGl2CustomShaderHandle = CompiledCustomShaderHandle & {
  readonly program: WebGl2ProgramHandle;
};

export function asWebGl2Tex(tex: GpuTextureHandle): WebGl2TextureHandle {
  return tex as WebGl2TextureHandle;
}
