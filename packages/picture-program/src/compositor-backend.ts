import type { PictureCompositorDocument } from "./gpu-compositor.js";
import type { HtmlRgbTransfer } from "./rgb-transfer.js";

export type CompositorBackendKind = "webgpu" | "webgl2";
export type CompositorHtmlRasterizerKind = "html-in-canvas" | "svg-foreign-object";

export type CompositorGpuInfo = {
  readonly vendor: string;
  readonly renderer: string;
  readonly hardwareAccelerated: boolean;
  readonly backend?: CompositorBackendKind;
  readonly htmlRasterizer?: CompositorHtmlRasterizerKind;
};

type WebGpuSourceHint = {
  readonly interpretation?: {
    readonly sampleAspectRatio?: { readonly numerator: number; readonly denominator: number };
    readonly picture?: {
      readonly alphaMode?: string;
      readonly colorPrimaries?: string;
      readonly colorMatrix?: string;
      readonly colorRange?: string;
    };
  };
};

/**
 * Pure capability classifier deciding whether a compiled picture compositor graph
 * can execute natively on the WebGPU zero-copy backend without losing any feature
 * parity against the WebGL2 backend.
 *
 * Custom GLSL ES 3.00 `shader` nodes, `temporal` accumulation, `animatedParams` /
 * `uniformBindings`, `canvas-leaf` nodes with upstream texture inputs, `rgb-transfer`
 * nodes using multi-zone HSL/curves `correction` or dynamic evaluators, straight-alpha
 * delivery, sprite-atlas HTML components, and non-BT.709/anamorphic/alpha video sources
 * stay on WebGL2 automatically.
 *
 * Self-contained (no outer module captures) so it can be embedded directly in
 * browser programme documents via `.toString()`.
 */
export function canRunCompositorOnWebGpu(
  compositor: PictureCompositorDocument | undefined,
  transfers: readonly HtmlRgbTransfer[] | undefined,
  sources?: readonly WebGpuSourceHint[] | undefined,
  canvas?: { readonly alpha?: "opaque" | "straight" } | undefined,
  setups?: readonly string[] | undefined,
  htmlInCanvas?: boolean,
): boolean {
  if (!compositor || !compositor.nodes || !compositor.root) return false;
  if (canvas?.alpha === "straight") return false;
  if (sources) {
    for (let i = 0; i < sources.length; i++) {
      const interp = sources[i]?.interpretation;
      if (!interp) continue;
      const sar = interp.sampleAspectRatio;
      if (sar && sar.numerator !== sar.denominator) return false;
      const pic = interp.picture;
      if (pic) {
        if (pic.alphaMode !== "opaque") return false;
        if (pic.colorPrimaries !== "bt709") return false;
        if (pic.colorMatrix !== "bt709") return false;
        if (pic.colorRange !== "limited") return false;
      }
    }
  }
  if (setups) {
    for (let i = 0; i < setups.length; i++) {
      const script = setups[i];
      if (typeof script === "string" && (script.includes("drawSprites") || /\batlas\s*:/.test(script))) {
        return false;
      }
    }
  }
  const supportedKinds = new Set([
    "box",
    "crop",
    "remap",
    "image",
    "video",
    "html-leaf",
    "canvas-leaf",
    "rgb-transfer",
    "alpha-mask",
    "alpha-mix",
    "spatial",
  ]);
  const nodes = compositor.nodes;
  for (const key of Object.keys(nodes)) {
    const node = nodes[key] as Record<string, unknown> | undefined;
    if (!node) continue;
    const kind = String(node.kind ?? "");
    if (!supportedKinds.has(kind)) return false;
    if (node.animatedParams !== undefined || node.uniformBindings !== undefined) return false;
    if (kind === "canvas-leaf") {
      const inputs = node.inputs as Record<string, unknown> | undefined;
      if (inputs && Object.keys(inputs).length > 0) return false;
      const contract = node.contract as { readonly checkpointable?: boolean } | undefined;
      if (contract?.checkpointable === true) return false;
    }
    if (kind === "rgb-transfer") {
      if (node.evaluate !== undefined) return false;
      const tr = transfers?.[node.transfer as number];
      if (tr && tr.correction !== undefined && tr.correction !== null) {
        return false;
      }
    }
  }
  return true;
}
