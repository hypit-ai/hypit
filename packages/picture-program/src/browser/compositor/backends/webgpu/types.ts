import type {
  GpuBindGroupLayout,
  GpuComputePipeline,
  GpuRenderPipeline,
  GpuTexture,
  GpuTextureView,
} from "../../../webgpu-types.js";
import type { CompiledCustomShaderHandle, GpuTextureHandle } from "../../gpu-driver.js";

/** Internal concrete WebGPU handle extensions (never exported above `backends/webgpu/`). */

export type WebGpuTextureHandle = GpuTextureHandle & {
  readonly raw: GpuTexture;
  readonly view: GpuTextureView;
  readonly renderView: GpuTextureView;
};

export type WebGpuCustomShaderHandle = CompiledCustomShaderHandle & {
  readonly bgl0: GpuBindGroupLayout;
  readonly renderPipeline?: GpuRenderPipeline;
  readonly computePipeline?: GpuComputePipeline;
};

export function asWebGpuTex(handle: GpuTextureHandle): WebGpuTextureHandle {
  return handle as WebGpuTextureHandle;
}
