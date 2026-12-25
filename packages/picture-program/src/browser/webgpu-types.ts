/** Minimal strict WebGPU browser type surface (zero global ambient pollution). */

export type GpuTextureFormat = "rgba8unorm" | "bgra8unorm" | "rgba16float" | "r32float" | "rgba32float" | string;

export interface GpuDestroyable {
  destroy(): void;
}

export interface GpuBuffer extends GpuDestroyable {
  readonly mapState?: "unmapped" | "pending" | "mapped";
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
}

export interface GpuTextureView {
  readonly label?: string;
}

export interface GpuTexture extends GpuDestroyable {
  createView(descriptor?: {
    readonly dimension?: "2d" | "3d";
    readonly baseMipLevel?: number;
    readonly mipLevelCount?: number;
  }): GpuTextureView;
}

export interface GpuExternalTexture {
  readonly label?: string;
}

export interface GpuSampler {
  readonly label?: string;
}

export interface GpuCompilationMessage {
  readonly message: string;
  readonly type: "error" | "warning" | "info";
  readonly lineNum: number;
  readonly linePos: number;
  readonly offset: number;
  readonly length: number;
}

export interface GpuCompilationInfo {
  readonly messages: readonly GpuCompilationMessage[];
}

export interface GpuError {
  readonly message: string;
}

export type GpuErrorFilter = "validation" | "out-of-memory" | "internal";

export interface GpuShaderModule {
  readonly label?: string;
  getCompilationInfo?(): Promise<GpuCompilationInfo>;
}

export interface GpuBindGroupLayout {
  readonly label?: string;
}

export interface GpuPipelineLayout {
  readonly label?: string;
}

export interface GpuRenderPipeline {
  readonly label?: string;
}

export interface GpuComputePipeline {
  readonly label?: string;
}

export interface GpuBindGroup {
  readonly label?: string;
}

export interface GpuCommandBuffer {
  readonly label?: string;
}

export interface GpuBlendComponent {
  readonly srcFactor: string;
  readonly dstFactor: string;
  readonly operation: string;
}

export interface GpuBlendState {
  readonly color: GpuBlendComponent;
  readonly alpha: GpuBlendComponent;
}

export interface GpuColorTargetState {
  readonly format: GpuTextureFormat;
  readonly blend?: GpuBlendState;
}

export interface GpuRenderPipelineDescriptor {
  readonly label?: string;
  readonly layout: GpuPipelineLayout;
  readonly vertex: {
    readonly module: GpuShaderModule;
    readonly entryPoint: string;
    readonly buffers?: readonly {
      readonly arrayStride: number;
      readonly attributes: readonly {
        readonly shaderLocation: number;
        readonly offset: number;
        readonly format: string;
      }[];
    }[];
  };
  readonly fragment: {
    readonly module: GpuShaderModule;
    readonly entryPoint: string;
    readonly targets: readonly GpuColorTargetState[];
  };
  readonly primitive: {
    readonly topology: string;
    readonly cullMode: string;
  };
}

export interface GpuComputePipelineDescriptor {
  readonly label?: string;
  readonly layout: GpuPipelineLayout;
  readonly compute: {
    readonly module: GpuShaderModule;
    readonly entryPoint: string;
  };
}

export interface GpuBindGroupLayoutEntry {
  readonly binding: number;
  readonly visibility: number;
  readonly buffer?: {
    readonly type: "uniform" | "storage" | "read-only-storage" | string;
    readonly hasDynamicOffset?: boolean;
    readonly minBindingSize?: number;
  };
  readonly sampler?: { readonly type: string };
  readonly texture?: { readonly sampleType: string; readonly viewDimension: string };
  readonly storageTexture?: {
    readonly access?: "write-only";
    readonly format: GpuTextureFormat;
    readonly viewDimension?: "2d";
  };
  readonly externalTexture?: Record<string, never>;
}

export interface GpuBufferBinding {
  readonly buffer: GpuBuffer;
  readonly offset: number;
  readonly size: number;
}

export interface GpuBindGroupEntry {
  readonly binding: number;
  readonly resource: GpuBufferBinding | GpuSampler | GpuTextureView | GpuExternalTexture;
}

export interface GpuRenderPassColorAttachment {
  readonly view: GpuTextureView;
  readonly loadOp: "clear" | "load";
  readonly storeOp: "store" | "discard";
  readonly clearValue?: { readonly r: number; readonly g: number; readonly b: number; readonly a: number };
}

export interface GpuRenderPassEncoder {
  setViewport(x: number, y: number, width: number, height: number, minDepth: number, maxDepth: number): void;
  setPipeline(pipeline: GpuRenderPipeline): void;
  setVertexBuffer(slot: number, buffer: GpuBuffer, offset?: number, size?: number): void;
  setBindGroup(index: number, bindGroup: GpuBindGroup, dynamicOffsets?: readonly number[]): void;
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  end(): void;
}

export interface GpuComputePassEncoder {
  setPipeline(pipeline: GpuComputePipeline): void;
  setBindGroup(index: number, bindGroup: GpuBindGroup, dynamicOffsets?: readonly number[]): void;
  dispatchWorkgroups(workgroupCountX: number, workgroupCountY?: number, workgroupCountZ?: number): void;
  end(): void;
}

export interface GpuCommandEncoder {
  beginRenderPass(descriptor: { readonly colorAttachments: readonly GpuRenderPassColorAttachment[] }): GpuRenderPassEncoder;
  beginComputePass(descriptor?: { readonly label?: string }): GpuComputePassEncoder;
  copyTextureToBuffer(
    source: { readonly texture: GpuTexture },
    destination: { readonly buffer: GpuBuffer; readonly offset?: number; readonly bytesPerRow: number; readonly rowsPerImage: number },
    copySize: readonly [number, number, number],
  ): void;
  copyTextureToTexture(
    source: { readonly texture: GpuTexture },
    destination: { readonly texture: GpuTexture },
    copySize: readonly [number, number, number],
  ): void;
  copyBufferToBuffer(
    source: GpuBuffer,
    sourceOffset: number,
    destination: GpuBuffer,
    destinationOffset: number,
    size: number,
  ): void;
  finish(): GpuCommandBuffer;
}

export interface GpuQueue {
  submit(commandBuffers: readonly GpuCommandBuffer[]): void;
  writeBuffer(buffer: GpuBuffer, bufferOffset: number, data: ArrayBufferView | ArrayBuffer, dataOffset?: number, size?: number): void;
  writeTexture(
    destination: { readonly texture: GpuTexture },
    data: ArrayBufferView | ArrayBuffer,
    dataLayout: { readonly offset?: number; readonly bytesPerRow: number; readonly rowsPerImage: number },
    size: readonly [number, number, number],
  ): void;
  copyExternalImageToTexture(
    source: { readonly source: CanvasImageSource | OffscreenCanvas; readonly flipY?: boolean },
    destination: { readonly texture: GpuTexture; readonly premultipliedAlpha?: boolean },
    copySize: readonly [number, number],
  ): void;
  onSubmittedWorkDone?(): Promise<void>;
}

export interface GpuAdapterInfo {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
}

export interface GpuDeviceLostInfo {
  readonly reason?: string;
  readonly message?: string;
}

export interface GpuUncapturedErrorEvent extends Event {
  readonly error?: { readonly message?: string } | unknown;
}

export interface GpuLimits {
  readonly maxTextureDimension2D?: number;
  readonly maxTextureDimension3D?: number;
  readonly maxBufferSize?: number;
  readonly minUniformBufferOffsetAlignment?: number;
}

export interface GpuDevice extends GpuDestroyable {
  readonly queue: GpuQueue;
  readonly limits?: GpuLimits;
  readonly lost: Promise<GpuDeviceLostInfo>;
  addEventListener?(type: "uncapturederror", listener: (event: GpuUncapturedErrorEvent) => void): void;
  pushErrorScope?(filter: GpuErrorFilter): void;
  popErrorScope?(): Promise<GpuError | null>;
  createBuffer(descriptor: { readonly size: number; readonly usage: number }): GpuBuffer;
  createTexture(descriptor: {
    readonly size: readonly [number, number, number];
    readonly dimension?: "2d" | "3d";
    readonly format: GpuTextureFormat;
    readonly usage: number;
    readonly mipLevelCount?: number;
  }): GpuTexture;
  createSampler(descriptor: {
    readonly magFilter: "linear" | "nearest";
    readonly minFilter: "linear" | "nearest";
    readonly mipmapFilter?: "linear" | "nearest";
    readonly addressModeU: string;
    readonly addressModeV: string;
    readonly addressModeW: string;
    readonly maxAnisotropy?: number;
  }): GpuSampler;
  createShaderModule(descriptor: { readonly label?: string; readonly code: string }): GpuShaderModule;
  createBindGroupLayout(descriptor: { readonly entries: readonly GpuBindGroupLayoutEntry[] }): GpuBindGroupLayout;
  createPipelineLayout(descriptor: { readonly bindGroupLayouts: readonly GpuBindGroupLayout[] }): GpuPipelineLayout;
  createRenderPipeline(descriptor: GpuRenderPipelineDescriptor): GpuRenderPipeline;
  createRenderPipelineAsync?(descriptor: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline>;
  createComputePipeline(descriptor: GpuComputePipelineDescriptor): GpuComputePipeline;
  createComputePipelineAsync?(descriptor: GpuComputePipelineDescriptor): Promise<GpuComputePipeline>;
  createBindGroup(descriptor: { readonly layout: GpuBindGroupLayout; readonly entries: readonly GpuBindGroupEntry[] }): GpuBindGroup;
  createCommandEncoder(): GpuCommandEncoder;
  importExternalTexture(descriptor: { readonly source: VideoFrame }): GpuExternalTexture;
}

export interface GpuAdapter {
  readonly info?: GpuAdapterInfo;
  readonly isFallbackAdapter?: boolean;
  readonly limits?: GpuLimits;
  requestDevice(descriptor?: { readonly requiredLimits?: Record<string, number> }): Promise<GpuDevice>;
}

export interface GpuNavigator {
  requestAdapter(options?: { readonly powerPreference?: string; readonly forceFallbackAdapter?: boolean }): Promise<GpuAdapter | null>;
  getPreferredCanvasFormat?(): GpuTextureFormat;
}

export interface GpuCanvasContext {
  configure(config: {
    readonly device: GpuDevice;
    readonly format: GpuTextureFormat;
    readonly alphaMode: "premultiplied" | "opaque";
    readonly usage?: number;
  }): void;
  unconfigure(): void;
  getCurrentTexture(): GpuTexture;
}

/** Standard WebGPU bitmask constants (identical to WebGPU spec enums). */
export const GPU_BUFFER_USAGE = {
  MAP_READ: 0x0001,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
} as const;

export const GPU_TEXTURE_USAGE = {
  COPY_SRC: 0x0001,
  COPY_DST: 0x0002,
  TEXTURE_BINDING: 0x0004,
  STORAGE_BINDING: 0x0008,
  RENDER_ATTACHMENT: 0x0010,
} as const;

export const GPU_SHADER_STAGE = {
  VERTEX: 0x1,
  FRAGMENT: 0x2,
  COMPUTE: 0x4,
} as const;

export const GPU_MAP_MODE = {
  READ: 0x0001,
} as const;

export function getNavigatorGpu(): GpuNavigator | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as typeof navigator & { readonly gpu?: GpuNavigator };
  return nav.gpu ?? null;
}

export function getWebGpuContext(canvas: OffscreenCanvas): GpuCanvasContext | null {
  return (canvas.getContext as unknown as (id: string) => GpuCanvasContext | null)("webgpu");
}
