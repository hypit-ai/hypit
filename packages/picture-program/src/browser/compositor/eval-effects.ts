import { srgbToLinearRgb } from "@hypit/media";
import {
  divideRational,
  exactTemporalRational,
  rational,
  rationalToNumber,
} from "@hypit/temporal/algebra";
import {
  PICTURE_GAUSSIAN_BLUR,
  gaussianBlurDownsampleScale,
  type PictureCompositorNode,
} from "../../gpu-compositor.js";
import { isDirectSurfaceProducer } from "../../node-descriptors.js";
import type { PictureRect } from "../../picture-space.js";
import {
  gaussianSupportMargin,
  mat4Identity,
  rectContains,
  rectUnion,
  type Mat4,
} from "../../space-math.js";
import type { SampleInstant } from "../../temporal-footprint.js";
import { evalAnimatedParamOn, evalDissolveEasing, parseColorRgb } from "../animation-eval.js";
import { solveNodeWorkRegion } from "./frame-geometry.js";
import { surfTarget, type GpuContext } from "./gpu-context.js";
import type { LeafRenderer } from "./leaves.js";
import type { ShaderAndGradePasses } from "./passes.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
  type RenderTarget,
  type RgbTransferOverride,
  type RuntimeCompositorNode,
} from "./types.js";

/**
 * Modular built-in effect evaluators extracted from `render-frame.ts`:
 * `color-space-convert`, `rgb-transfer` (consuming Stage-2 fused `inputSpace`/`outputSpace`),
 * `blur`, `border`, `shadow`, `dissolve`, `alpha-mix`, and `path-mask`.
 */

type QuantizedRegion = { readonly region: PictureRect; readonly width: number; readonly height: number };

export type EffectsEvalContext = {
  readonly gpu: GpuContext;
  readonly host: CompositorHostDeps;
  readonly leaves: LeafRenderer;
  readonly passes: ShaderAndGradePasses;
  readonly compNodes: Readonly<Record<string, RuntimeCompositorNode>>;
  readonly sharedNodeSet: ReadonlySet<string> | null;
  readonly nodeIsLinear: (id: string) => boolean;
  readonly surfaceFormatFor: (id: string) => OffscreenSurfaceFormat;
  readonly nodeSupport: (id: string, inst: SampleInstant) => PictureRect;
  readonly evalDynamic: (id: string, node: RuntimeCompositorNode, inst: SampleInstant) => unknown;
  readonly evalMatteControl: (
    node: Extract<PictureCompositorNode, { readonly kind: "alpha-mix" }>,
    inst: SampleInstant,
  ) => { readonly feather: number; readonly opacity: number };
  readonly quantizeRegion: (rect: PictureRect, density: number) => QuantizedRegion;
  readonly compositeContentToken: (id: string, inst: SampleInstant, q: QuantizedRegion) => string;
  readonly acquireInputSurfaceOrHandoff: (
    childId: string,
    q: QuantizedRegion,
    requiredFmt: OffscreenSurfaceFormat,
    density: number,
    inst: SampleInstant,
    requireOwnedCopy?: boolean,
    mipmapped?: boolean,
  ) => Promise<CompositorSurface>;
  readonly evalToSurface: (
    nodeId: string,
    density: number,
    requestedRegion: PictureRect | null,
    inst: SampleInstant,
    bypassShared?: boolean,
    mipmapped?: boolean,
  ) => Promise<CompositorSurface | null>;
  readonly renderIntoTarget: (
    nodeId: string,
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    worldMatrix: Mat4,
    opacity: number,
    clipRect: PictureRect | null,
    clipRadius: number,
    density: number,
    inst: SampleInstant,
    bypassShared?: boolean,
  ) => Promise<void>;
};

export type BuiltinEffectNode = Extract<
  RuntimeCompositorNode,
  { readonly kind: "color-space-convert" | "rgb-transfer" | "blur" | "border" | "shadow" | "dissolve" | "alpha-mix" | "path-mask" }
>;

function prepareMatteSurface(
  gpu: GpuContext,
  rawMatteSurf: CompositorSurface,
  mode: "alpha" | "luma" | undefined,
  matteIsLinear: boolean,
  feather: number,
  opacity: number,
  q: QuantizedRegion,
  density: number,
): { readonly surf: CompositorSurface; readonly owned: boolean; readonly effectiveMode: number; readonly effectiveOpacity: number } {
  if (feather <= PICTURE_GAUSSIAN_BLUR.zeroEpsilon) {
    return {
      surf: rawMatteSurf,
      owned: false,
      effectiveMode: mode === "luma" ? (matteIsLinear ? 2 : 1) : 0,
      effectiveOpacity: opacity,
    };
  }
  const blurScale = gaussianBlurDownsampleScale(feather);
  const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.width * blurScale)));
  const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.height * blurScale)));
  const blurX = gpu.acquireSurface(bw, bh, q.region, rawMatteSurf.format);
  let blurY: CompositorSurface | null = null;
  try {
    blurY = gpu.acquireSurface(bw, bh, q.region, rawMatteSurf.format);
    gpu.runGaussianBlurPass(blurX, rawMatteSurf.view!, 1, 0, q.region.width, q.region.height, feather, density * blurScale, 1, mode === "luma" ? (matteIsLinear ? 4 : 2) : 1);
    gpu.runGaussianBlurPass(blurY, blurX.view!, 0, 1, q.region.width, q.region.height, feather, density * blurScale, opacity, 1);
    return { surf: blurY, owned: true, effectiveMode: 0, effectiveOpacity: 1 };
  } catch (err) {
    if (blurY) gpu.releaseSurface(blurY);
    throw err;
  } finally {
    gpu.releaseSurface(blurX);
  }
}

export async function evalBuiltinEffectNode(
  ctx: EffectsEvalContext,
  nodeId: string,
  node: BuiltinEffectNode,
  sup: PictureRect,
  target: PictureRect,
  requestedRegion: PictureRect | null,
  density: number,
  inst: SampleInstant,
  df: number,
): Promise<CompositorSurface | null> {
  const {
    gpu,
    host,
    leaves,
    passes,
    compNodes,
    sharedNodeSet,
    nodeIsLinear,
    surfaceFormatFor,
    nodeSupport,
    evalDynamic,
    evalMatteControl,
    quantizeRegion,
    compositeContentToken,
    acquireInputSurfaceOrHandoff,
    evalToSurface,
    renderIntoTarget,
  } = ctx;

  if (node.kind === "color-space-convert") {
    const innerId = node.input;
    const innerNode = compNodes[innerId];
    const innerNotShared = sharedNodeSet === null || !sharedNodeSet.has(innerId);
    // Zero-copy direct convert when input is an unshared rasterizing surface producer.
    if (
      innerNode && innerNotShared
      && isDirectSurfaceProducer(innerNode)
      && innerNode.kind !== "image"
      && innerNode.kind !== "video"
      && innerNode.kind !== "canvas-leaf"
      && innerNode.kind !== "path-mask"
      && innerNode.kind !== "border"
      && innerNode.kind !== "shadow"
      && innerNode.kind !== "rgb-transfer"
      && innerNode.kind !== "color-space-convert"
    ) {
      const directSurf = await evalToSurface(innerId, density, target, inst);
      if (!directSurf) return null;
      if (!directSurf.externalSource) {
        try {
          return gpu.runColorSpaceConvertPass(directSurf, node.direction, surfaceFormatFor(nodeId));
        } finally {
          gpu.releaseSurface(directSurf);
        }
      }
      gpu.releaseSurface(directSurf);
    }
    const q = quantizeRegion(target, density);
    const inpFmt = surfaceFormatFor(node.input);
    const inp = gpu.acquireSurface(q.width, q.height, q.region, inpFmt);
    try {
      const inpTarget = surfTarget(inp);
      gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
      await renderIntoTarget(node.input, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, inst);
      inp.contentToken = compositeContentToken(node.input, inst, q);
      return gpu.runColorSpaceConvertPass(inp, node.direction, surfaceFormatFor(nodeId));
    } finally {
      gpu.releaseSurface(inp);
    }
  }

  if (node.kind === "rgb-transfer") {
    const evalOverride = (node.evaluate !== undefined || node.builtinEvaluator !== undefined)
      ? ((evalDynamic(nodeId, node, inst) as RgbTransferOverride | null) ?? null)
      : null;
    const override = node.transferOverride
      ? (evalOverride ? { ...evalOverride, ...node.transferOverride } : node.transferOverride)
      : evalOverride;
    const baseTransfer = host.getRgbTransfers()[node.transfer];
    const detail = override && Object.prototype.hasOwnProperty.call(override, "detail") ? (override.detail ?? undefined) : baseTransfer?.detail;
    const hasDetailKernel = Boolean((detail?.sharpen ?? 0) !== 0 || (detail?.clarity ?? 0) !== 0);
    const detailMargin = hasDetailKernel
      ? Math.ceil(Math.min(node.reference.width, node.reference.height) / 40) + 4
      : 0;
    const { workRegion } = solveNodeWorkRegion({
      outputDomain: sup,
      requestedRegion,
      inputMargin: detailMargin,
    });
    const q = quantizeRegion(workRegion, density);
    const outLinear = node.outputSpace !== undefined ? node.outputSpace === "linear-srgb" : nodeIsLinear(nodeId);
    const inLinear = node.inputSpace !== undefined ? node.inputSpace === "linear-srgb" : nodeIsLinear(node.input);
    const isFusedCsc = inLinear !== outLinear || node.inputSpace !== undefined || node.outputSpace !== undefined;
    const sourceId = node.input;
    const sourceNode = compNodes[sourceId];
    const sourceNotShared = sharedNodeSet === null || !sharedNodeSet.has(sourceId);
    // Zero-copy direct-surface handoff when source is an unshared rasterizing producer with matching bounds.
    if (
      !hasDetailKernel
      && sourceNode !== undefined
      && sourceNotShared
      && isDirectSurfaceProducer(sourceNode)
      && sourceNode.kind !== "image"
      && sourceNode.kind !== "canvas-leaf"
      && sourceNode.kind !== "path-mask"
      && sourceNode.kind !== "border"
      && sourceNode.kind !== "shadow"
      && sourceNode.kind !== "color-space-convert"
    ) {
      const directSurf = await evalToSurface(sourceId, density, target, inst);
      if (!directSurf) return null;
      if (
        !directSurf.externalSource
        && !directSurf.uvRot
        && directSurf.view != null
        && directSurf.width <= q.width + 64
        && directSurf.height <= q.height + 64
        && ((detail?.grain ?? 0) === 0 || (directSurf.width >= q.width - 2 && directSurf.height >= q.height - 2))
        && rectContains(directSurf.region, q.region)
      ) {
        if (isFusedCsc) gpu.stats.fusedColorTransferPasses += 1;
        gpu.stats.directSurfaceHandoffs += 1;
        try {
          return passes.runRgbTransfer(
            directSurf,
            node.transfer,
            df,
            node.reference,
            override,
            surfaceFormatFor(nodeId),
            outLinear,
            inLinear,
          );
        } catch (err) {
          gpu.releaseSurface(directSurf);
          throw err;
        }
      }
      gpu.releaseSurface(directSurf);
    }
    const inp = gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(sourceId));
    try {
      const inpTarget = surfTarget(inp);
      gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
      await renderIntoTarget(sourceId, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, inst);
      inp.contentToken = compositeContentToken(sourceId, inst, q);
      if (isFusedCsc) gpu.stats.fusedColorTransferPasses += 1;
      return passes.runRgbTransfer(
        inp,
        node.transfer,
        df,
        node.reference,
        override,
        surfaceFormatFor(nodeId),
        outLinear,
        inLinear,
      );
    } catch (err) {
      gpu.releaseSurface(inp);
      throw err;
    }
  }

  if (node.kind === "blur") {
    const radius = Math.max(0, node.radiusParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.radiusParam, inst, node.radius) : node.radius);
    if (radius <= PICTURE_GAUSSIAN_BLUR.zeroEpsilon) {
      return await evalToSurface(node.input, density, target, inst);
    }
    const { workRegion } = solveNodeWorkRegion({
      outputDomain: sup,
      requestedRegion,
      inputMargin: gaussianSupportMargin(radius),
    });
    const q = quantizeRegion(workRegion, density);
    const fmt = surfaceFormatFor(nodeId);
    const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, inst);
    try {
      const blurScale = gaussianBlurDownsampleScale(radius);
      const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.width * blurScale)));
      const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.height * blurScale)));
      const blurX = gpu.acquireSurface(bw, bh, q.region, fmt);
      const out = gpu.acquireSurface(bw, bh, q.region, fmt);
      try {
        gpu.flushPendingClear(inp.view);
        gpu.runGaussianBlurPass(blurX, inp.view!, 1, 0, q.region.width, q.region.height, radius, density * blurScale, 1, 0);
        gpu.runGaussianBlurPass(out, blurX.view!, 0, 1, q.region.width, q.region.height, radius, density * blurScale, 1, 0);
        out.contentToken = `blur:${inp.contentToken}|r=${radius.toFixed(3)}|${bw}x${bh}|${fmt}`;
        return out;
      } catch (err) {
        gpu.releaseSurface(out);
        throw err;
      } finally {
        gpu.releaseSurface(blurX);
      }
    } finally {
      gpu.releaseSurface(inp);
    }
  }

  if (node.kind === "border") {
    const width = Math.max(0, node.widthParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.widthParam, inst, node.width) : node.width);
    if (width <= 1e-6) {
      return await evalToSurface(node.input, density, target, inst);
    }
    const color = node.colorParam ? parseColorRgb(evalAnimatedParamOn(host.timeEval, node, node.colorParam, inst, null), node.color) : node.color;
    const q = quantizeRegion(target, density);
    const fmt = surfaceFormatFor(nodeId);
    const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, inst);
    const out = gpu.acquireSurface(q.width, q.height, q.region, fmt);
    try {
      const bRef = node.fitToInput ? nodeSupport(node.input, inst) : node.reference;
      const bColor = nodeIsLinear(nodeId) ? srgbToLinearRgb(color) : color;
      gpu.borderU[0] = q.region.x; gpu.borderU[1] = q.region.y; gpu.borderU[2] = q.region.width; gpu.borderU[3] = q.region.height;
      gpu.borderU[4] = bRef.x; gpu.borderU[5] = bRef.y; gpu.borderU[6] = bRef.width; gpu.borderU[7] = bRef.height;
      gpu.borderU[8] = bColor[0]; gpu.borderU[9] = bColor[1]; gpu.borderU[10] = bColor[2]; gpu.borderU[11] = width;
      gpu.borderU[12] = q.width; gpu.borderU[13] = q.height; gpu.borderU[14] = 0; gpu.borderU[15] = 0;
      const uBinding = gpu.writeUniformFloats(gpu.borderU);
      const bg = gpu.device.createBindGroup({
        layout: gpu.bglU1Tex1Samp,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: gpu.linearSampler },
          { binding: 2, resource: inp.view! },
        ],
      });
      gpu.flushPendingClear(inp.view);
      const enc = gpu.ensureEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      pass.setViewport(0, 0, q.width, q.height, 0, 1);
      pass.setPipeline(gpu.getFullPipeline("border", fmt));
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      out.contentToken = `border:${inp.contentToken}|w=${width.toFixed(3)}|c=${color[0].toFixed(3)},${color[1].toFixed(3)},${color[2].toFixed(3)}|${q.width}x${q.height}|${fmt}`;
      return out;
    } catch (err) {
      gpu.releaseSurface(out);
      throw err;
    } finally {
      gpu.releaseSurface(inp);
    }
  }

  if (node.kind === "shadow") {
    const color = node.colorParam ? parseColorRgb(evalAnimatedParamOn(host.timeEval, node, node.colorParam, inst, null), node.color) : node.color;
    const rawOp = node.opacityParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.opacityParam, inst, node.opacity) * (node.opacityScale ?? 1)
      : node.opacity;
    const shadowOpacity = Math.max(0, Math.min(1, rawOp));
    if (shadowOpacity <= 1e-6) {
      return await evalToSurface(node.input, density, target, inst);
    }
    let ox = node.offset[0], oy = node.offset[1];
    if (node.offsetParam) {
      const v = evalAnimatedParamOn<readonly [number, number]>(host.timeEval, node, node.offsetParam, inst, node.offset);
      if (Array.isArray(v)) { ox = v[0]; oy = v[1]; }
    }
    if (node.offsetXParam) ox = evalAnimatedParamOn<number>(host.timeEval, node, node.offsetXParam, inst, ox);
    if (node.offsetYParam) oy = evalAnimatedParamOn<number>(host.timeEval, node, node.offsetYParam, inst, oy);
    const blur = Math.max(0, node.blurParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.blurParam, inst, node.blur) : node.blur);
    const inputSup = nodeSupport(node.input, inst);
    const { workRegion } = solveNodeWorkRegion({
      outputDomain: sup,
      samplingBounds: rectUnion([sup, inputSup]),
      requestedRegion,
      inputMargin: gaussianSupportMargin(blur),
      inputShift: [-ox, -oy],
    });
    const q = quantizeRegion(workRegion, density);
    const blurScale = gaussianBlurDownsampleScale(blur);
    const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.width * blurScale)));
    const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.height * blurScale)));
    const fmt = surfaceFormatFor(nodeId);
    const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, inst);
    const blurX = gpu.acquireSurface(bw, bh, q.region);
    const blurY = gpu.acquireSurface(bw, bh, q.region);
    const out = gpu.acquireSurface(q.width, q.height, q.region, fmt);
    try {
      gpu.flushPendingClear(inp.view);
      gpu.runGaussianBlurPass(blurX, inp.view!, 1, 0, q.region.width, q.region.height, blur, density * blurScale, 1, 3);
      gpu.runGaussianBlurPass(blurY, blurX.view!, 0, 1, q.region.width, q.region.height, blur, density * blurScale, 1, 3);
      const sColor = nodeIsLinear(nodeId) ? srgbToLinearRgb(color) : color;
      gpu.shadowCompU[0] = q.region.x; gpu.shadowCompU[1] = q.region.y; gpu.shadowCompU[2] = q.region.width; gpu.shadowCompU[3] = q.region.height;
      gpu.shadowCompU[4] = sColor[0]; gpu.shadowCompU[5] = sColor[1]; gpu.shadowCompU[6] = sColor[2]; gpu.shadowCompU[7] = shadowOpacity;
      gpu.shadowCompU[8] = ox; gpu.shadowCompU[9] = oy; gpu.shadowCompU[10] = 0; gpu.shadowCompU[11] = 0;
      const uBinding = gpu.writeUniformFloats(gpu.shadowCompU);
      const bg = gpu.device.createBindGroup({
        layout: gpu.bglU1Tex2Samp,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: gpu.linearSampler },
          { binding: 2, resource: inp.view! },
          { binding: 3, resource: blurY.view! },
        ],
      });
      const enc = gpu.ensureEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      pass.setViewport(0, 0, q.width, q.height, 0, 1);
      pass.setPipeline(gpu.getFullPipeline("shadowComp", fmt));
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      out.contentToken = `shadow:${inp.contentToken}|b=${blur.toFixed(3)}|o=${shadowOpacity.toFixed(3)}|off=${ox.toFixed(2)},${oy.toFixed(2)}|c=${color[0].toFixed(3)},${color[1].toFixed(3)},${color[2].toFixed(3)}|${q.width}x${q.height}|${fmt}`;
      return out;
    } catch (err) {
      gpu.releaseSurface(out);
      throw err;
    } finally {
      gpu.releaseSurface(inp);
      gpu.releaseSurface(blurX);
      gpu.releaseSurface(blurY);
    }
  }

  if (node.kind === "dissolve") {
    let progress: number;
    if (node.progressParam) {
      const v = evalAnimatedParamOn<number>(host.timeEval, node, node.progressParam, inst, node.progress ?? 1);
      progress = Math.max(0, Math.min(1, typeof v === "number" && Number.isFinite(v) ? v : (node.progress ?? 1)));
    } else if (typeof node.progress === "number") {
      progress = Math.max(0, Math.min(1, node.progress));
    } else {
      const ctrlName = node.progressControl ?? "progress";
      const tRat = host.timeEval.readControlTimeRat(node.controls, ctrlName, inst);
      const durRat = node.duration !== undefined ? exactTemporalRational(node.duration) : rational(1n);
      const rawP = durRat.numerator > 0n
        ? Math.max(0, Math.min(1, rationalToNumber(divideRational(tRat, durRat))))
        : 1;
      progress = evalDissolveEasing(rawP, node.easing ?? "linear");
    }
    if (progress <= 1e-6) {
      return await evalToSurface(node.outgoing, density, target, inst);
    }
    if (progress >= 1 - 1e-6) {
      return await evalToSurface(node.incoming, density, target, inst);
    }
    const q = quantizeRegion(target, density);
    const fmt = surfaceFormatFor(nodeId);
    const outFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.outgoing) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const inFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.incoming) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    let outSurf: CompositorSurface | null = null;
    let inSurf: CompositorSurface | null = null;
    let res: CompositorSurface | null = null;
    try {
      outSurf = await acquireInputSurfaceOrHandoff(node.outgoing, q, outFmt, density, inst);
      inSurf = await acquireInputSurfaceOrHandoff(node.incoming, q, inFmt, density, inst);
      res = gpu.acquireSurface(q.width, q.height, q.region, fmt);
      gpu.dissolveU[0] = progress; gpu.dissolveU[1] = 0; gpu.dissolveU[2] = 0; gpu.dissolveU[3] = 0;
      const uBinding = gpu.writeUniformFloats(gpu.dissolveU);
      const bg = gpu.device.createBindGroup({
        layout: gpu.bglU1Tex2Samp,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: gpu.linearSampler },
          { binding: 2, resource: outSurf.view! },
          { binding: 3, resource: inSurf.view! },
        ],
      });
      gpu.flushPendingClear(outSurf.view);
      gpu.flushPendingClear(inSurf.view);
      const enc = gpu.ensureEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: res.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      pass.setViewport(0, 0, q.width, q.height, 0, 1);
      pass.setPipeline(gpu.getFullPipeline("dissolve", fmt));
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      res.contentToken = `diss:${outSurf.contentToken}\0${inSurf.contentToken}|p=${progress.toFixed(5)}|${q.width}x${q.height}|${fmt}`;
      return res;
    } catch (err) {
      if (res) gpu.releaseSurface(res);
      throw err;
    } finally {
      if (outSurf) gpu.releaseSurface(outSurf);
      if (inSurf) gpu.releaseSurface(inSurf);
    }
  }

  if (node.kind === "alpha-mix") {
    const { feather, opacity: matteOp } = evalMatteControl(node, inst);
    const hasContent = node.content !== undefined;
    if (matteOp <= 1e-6) {
      if (node.invert) return await evalToSurface(node.effect, density, target, inst);
      return hasContent ? await evalToSurface(node.content!, density, target, inst) : null;
    }
    const { workRegion } = solveNodeWorkRegion({
      outputDomain: sup,
      requestedRegion,
      inputMargin: gaussianSupportMargin(feather),
    });
    const q = quantizeRegion(workRegion, density);
    const fmt = surfaceFormatFor(nodeId);
    const contentFmt: OffscreenSurfaceFormat = (hasContent && (surfaceFormatFor(node.content!) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT)) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const effectFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.effect) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const matteNode = compNodes[node.matte];
    const matteNeedsFloat16 = matteNode?.kind !== "path-mask" && surfaceFormatFor(node.matte) === FLOAT16_FORMAT;
    const matteFmt: OffscreenSurfaceFormat = matteNeedsFloat16 ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    let contentSurf: CompositorSurface | null = null;
    let effectSurf: CompositorSurface | null = null;
    let rawMatteSurf: CompositorSurface | null = null;
    let preparedMatte: ReturnType<typeof prepareMatteSurface> | null = null;
    try {
      if (hasContent) {
        contentSurf = await acquireInputSurfaceOrHandoff(node.content!, q, contentFmt, density, inst);
      }
      effectSurf = await acquireInputSurfaceOrHandoff(node.effect, q, effectFmt, density, inst);
      rawMatteSurf = await acquireInputSurfaceOrHandoff(node.matte, q, matteFmt, density, inst);
      gpu.flushPendingClear(rawMatteSurf.view);
      preparedMatte = prepareMatteSurface(gpu, rawMatteSurf, node.mode, nodeIsLinear(node.matte), feather, matteOp, q, density);
      const out = gpu.acquireSurface(q.width, q.height, q.region, fmt);
      try {
        gpu.matteU[0] = preparedMatte.effectiveMode;
        gpu.matteU[1] = node.invert ? 1 : 0;
        gpu.matteU[2] = preparedMatte.effectiveOpacity;
        gpu.matteU[3] = hasContent ? 1 : 0;
        const uBinding = gpu.writeUniformFloats(gpu.matteU);
        const bg = gpu.device.createBindGroup({
          layout: gpu.bglU1Tex3Samp,
          entries: [
            { binding: 0, resource: uBinding },
            { binding: 1, resource: gpu.linearSampler },
            { binding: 2, resource: contentSurf ? contentSurf.view! : gpu.empty2dView },
            { binding: 3, resource: effectSurf.view! },
            { binding: 4, resource: preparedMatte.surf.view! },
          ],
        });
        gpu.flushPendingClear(contentSurf?.view);
        gpu.flushPendingClear(effectSurf.view);
        gpu.flushPendingClear(preparedMatte.surf.view);
        const enc = gpu.ensureEncoder();
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
        pass.setViewport(0, 0, q.width, q.height, 0, 1);
        pass.setPipeline(gpu.getFullPipeline("alphaMix", fmt));
        pass.setBindGroup(0, bg);
        pass.draw(3);
        pass.end();
        out.contentToken = `amix:${contentSurf?.contentToken ?? ""}\0${effectSurf.contentToken}\0${rawMatteSurf.contentToken}|f=${feather.toFixed(3)}|o=${matteOp.toFixed(3)}|${node.mode ?? "alpha"}|${node.invert ? 1 : 0}|${q.width}x${q.height}|${fmt}`;
        return out;
      } catch (err) {
        gpu.releaseSurface(out);
        throw err;
      }
    } finally {
      if (preparedMatte && preparedMatte.owned) gpu.releaseSurface(preparedMatte.surf);
      if (contentSurf) gpu.releaseSurface(contentSurf);
      if (effectSurf) gpu.releaseSurface(effectSurf);
      if (rawMatteSurf) gpu.releaseSurface(rawMatteSurf);
    }
  }

  return leaves.rasterizePathMask(nodeId, node, quantizeRegion(target, density), density, inst);
}
