import {
  PICTURE_GAUSSIAN_BLUR,
  shaderNodeTemporalSupport,
  temporalOperatorFrameRadius,
  type PictureSurfacePrecision,
  type PictureCompositorDocument,
  type PictureCompositorNode,
  type PictureVideoTemporalBudget,
} from "./gpu-compositor.js";
import { compositorChildIds, compositorContentChildIds } from "./node-descriptors.js";
import type { PictureRect } from "./picture-space.js";
import type { PictureFrameSpan, PictureVideoSource } from "./types.js";
import { pictureTimeMapSpeedBounds } from "./time-map.js";
import {
  gaussianSupportMargin,
  isAxisAligned2d,
  mat4TranslateScale,
  projectPicture,
  rectEmpty,
  rectExpand,
  rectExpandUniform,
  rectIntersect,
  rectShift,
  rectUnion,
  unmapAxisAlignedRect,
} from "./space-math.js";

/**
 * Canonical Stage 2 compositor DAG traversal, hashing, and static analysis passes
 * (shared across optimize-graph, picture-program, and Stage 4 browser compositor).
 */

export type WorkingColorSpace = "srgb" | "linear-srgb";

export type StaticBound =
  | { readonly kind: "empty" }
  | { readonly kind: "rect"; readonly rect: PictureRect }
  | { readonly kind: "unbounded" };

const BOUND_EMPTY: StaticBound = { kind: "empty" };
const BOUND_UNBOUNDED: StaticBound = { kind: "unbounded" };

export function isDestructiveStencilBlend(mode: string | undefined): boolean {
  return mode === "stencil-alpha" || mode === "stencil-luma";
}

export { compositorChildIds, compositorContentChildIds };

/** Deterministic 128-bit FNV-mixed structural fingerprint (browser- and Node-safe, zero crypto dep). */
export function hash128(text: string): string {
  const words = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  for (let index = 0; index < text.length; index += 1) {
    const ch = text.charCodeAt(index);
    words[0] = Math.imul(words[0]! ^ ch, 0x01000193);
    words[1] = Math.imul(words[1]! ^ ch, 0x85ebca6b);
    words[2] = Math.imul(words[2]! ^ ch, 0xc2b2ae35);
    words[3] = Math.imul(words[3]! ^ ch, 0x27d4eb2d);
  }
  return words.map(value => (value >>> 0).toString(16).padStart(8, "0")).join("");
}

/** Deterministic sampled hash for a packed 3D LUT table. */
export function hashLutTable(table: { readonly size: number; readonly rgb: string }): string {
  const data = table.rgb;
  const step = Math.max(1, Math.floor(data.length / 256));
  let sample = `${table.size}:${data.length}:`;
  for (let i = 0; i < data.length; i += step) sample += data[i];
  return hash128(sample);
}

/** Reachable post-order traversal (children appear before parents). */
export function compositorPostOrder(
  root: string,
  nodes: Readonly<Record<string, PictureCompositorNode>>,
): readonly string[] {
  const order: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    const node = nodes[id];
    if (node === undefined) return;
    visited.add(id);
    for (const cid of compositorChildIds(node)) visit(cid);
    order.push(id);
  };
  visit(root);
  return order;
}

/** Stage 2 static pass: propagate working color space (`"srgb"` | `"linear-srgb"`) to every reachable node. */
export function analyzeCompositorColorSpaces(
  compositor: Pick<PictureCompositorDocument, "root" | "nodes" | "workingSpace">,
): Readonly<Record<string, WorkingColorSpace>> {
  const rootSpace: WorkingColorSpace = compositor.workingSpace?.colorSpace === "linear-srgb" ? "linear-srgb" : "srgb";
  const spaces: Record<string, WorkingColorSpace> = Object.create(null);
  const contentSpaces: Record<string, WorkingColorSpace> = Object.create(null);
  const dataConsumed = new Set<string>();
  const visit = (id: string, space: WorkingColorSpace, isContentEdge: boolean): void => {
    if (!id) return;
    const node = compositor.nodes[id];
    if (node === undefined) return;
    const effectiveSpace: WorkingColorSpace = node.kind === "color-space-convert"
      ? (node.direction === "srgb-to-linear" ? "linear-srgb" : "srgb")
      : node.kind === "rgb-transfer" && node.outputSpace !== undefined
        ? node.outputSpace
        : (isContentEdge ? space : "srgb");
    if (isContentEdge) {
      if (dataConsumed.has(id) && effectiveSpace === "linear-srgb") {
        throw new Error(
          `Compositor node "${id}" is consumed both as raw "data" ("srgb") and as "linear-srgb" color.`,
        );
      }
      const priorContent = contentSpaces[id];
      if (priorContent !== undefined) {
        if (priorContent !== effectiveSpace) {
          throw new Error(
            `Compositor node "${id}" is consumed in conflicting working color spaces ("${priorContent}" vs "${effectiveSpace}").`,
          );
        }
        return;
      }
      contentSpaces[id] = effectiveSpace;
      spaces[id] = effectiveSpace;
    } else {
      if (contentSpaces[id] === "linear-srgb") {
        throw new Error(
          `Compositor node "${id}" is consumed both as "linear-srgb" color and as raw "data" ("srgb").`,
        );
      }
      if (dataConsumed.has(id)) return;
      dataConsumed.add(id);
      if (spaces[id] === undefined) spaces[id] = effectiveSpace;
    }
    if (node.kind === "color-space-convert") {
      visit(node.input, node.direction === "srgb-to-linear" ? "srgb" : "linear-srgb", true);
      return;
    }
    if (node.kind === "rgb-transfer" && node.inputSpace !== undefined) {
      visit(node.input, node.inputSpace, true);
      return;
    }
    const contentSet = new Set(compositorContentChildIds(node));
    for (const cid of compositorChildIds(node)) {
      const childIsContent = isContentEdge && contentSet.has(cid);
      visit(cid, childIsContent ? effectiveSpace : "srgb", childIsContent);
    }
  };
  visit(compositor.root, rootSpace, true);
  return spaces;
}

/**
 * Stage 2 static pass: infer minimal offscreen surface precision (`"rgba8"` | `"rgba16f"`) per reachable node.
 * Preserves unclamped float16 precision wherever linear-srgb, temporal accumulation, rgb-transfer, or explicit
 * float16 shader chains require it, while keeping pure 8-bit branches on `"rgba8"`.
 */
export function analyzeCompositorSurfaceFormats(
  compositor: Pick<PictureCompositorDocument, "root" | "nodes">,
  nodeSpaces: Readonly<Record<string, WorkingColorSpace>>,
): Readonly<Record<string, PictureSurfacePrecision>> {
  const nodes = compositor.nodes;
  const hasF16SourceCache = new Map<string, boolean>();
  const visiting = new Set<string>();

  const hasF16Source = (id: string): boolean => {
    const cached = hasF16SourceCache.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return false;
    const node = nodes[id];
    if (node === undefined) {
      hasF16SourceCache.set(id, false);
      return false;
    }
    visiting.add(id);
    let res = false;
    if (nodeSpaces[id] === "linear-srgb") {
      res = true;
    } else if (node.kind === "temporal") {
      res = true;
    } else if (node.kind === "rgb-transfer") {
      res = node.outputSpace !== "srgb";
    } else if (node.kind === "color-space-convert") {
      res = node.direction === "srgb-to-linear";
    } else if (node.kind === "shader") {
      const lastPass = node.passes[node.passes.length - 1];
      const effectivePrec = lastPass?.precision ?? node.precision;
      if (effectivePrec === "rgba16f") res = true;
      else if (effectivePrec === "rgba8") res = false;
      else res = Object.values(node.inputs).some(cid => hasF16Source(cid));
    } else if (
      node.kind === "image" || node.kind === "video"
      || node.kind === "canvas-leaf" || node.kind === "path-mask"
    ) {
      res = false;
    } else {
      res = compositorContentChildIds(node).some(cid => hasF16Source(cid));
    }
    visiting.delete(id);
    hasF16SourceCache.set(id, res);
    return res;
  };

  const feedsF16Consumer = new Set<string>();
  const queue: string[] = [];
  const enqueue = (id: string): void => {
    if (!id || feedsF16Consumer.has(id)) return;
    feedsF16Consumer.add(id);
    queue.push(id);
  };
  for (const node of Object.values(nodes)) {
    if (node.kind === "rgb-transfer" || node.kind === "temporal") {
      enqueue(node.input);
    } else if (node.kind === "shader") {
      for (const cid of Object.values(node.inputs)) enqueue(cid);
    }
  }
  while (queue.length > 0) {
    const id = queue.pop()!;
    const node = nodes[id];
    if (node === undefined) continue;
    if (node.kind === "rgb-transfer" || node.kind === "temporal" || node.kind === "shader" || node.kind === "color-space-convert") {
      continue;
    }
    for (const cid of compositorContentChildIds(node)) enqueue(cid);
  }

  const formats: Record<string, PictureSurfacePrecision> = Object.create(null);
  for (const [id, node] of Object.entries(nodes)) {
    if (nodeSpaces[id] === "linear-srgb") {
      formats[id] = "rgba16f";
    } else if (node.kind === "color-space-convert") {
      formats[id] = node.direction === "srgb-to-linear" ? "rgba16f" : "rgba8";
    } else if (node.kind === "rgb-transfer" && node.outputSpace !== undefined) {
      formats[id] = node.outputSpace === "linear-srgb" ? "rgba16f" : "rgba8";
    } else if (node.kind === "temporal") {
      formats[id] = "rgba16f";
    } else if (node.kind === "shader" && (node.passes[node.passes.length - 1]?.precision ?? node.precision) === "rgba16f") {
      formats[id] = "rgba16f";
    } else if (node.kind === "shader" && (node.passes[node.passes.length - 1]?.precision ?? node.precision) === "rgba8") {
      formats[id] = "rgba8";
    } else if (hasF16Source(id) && feedsF16Consumer.has(id)) {
      formats[id] = "rgba16f";
    } else {
      formats[id] = "rgba8";
    }
  }
  return formats;
}

/** Stage 2 static pass: compute static DAG parent fan-out and sorted list of shared nodes (`fanOut > 1`). */
export function analyzeCompositorFanOut(
  compositor: Pick<PictureCompositorDocument, "root" | "nodes">,
): { readonly fanOut: ReadonlyMap<string, number>; readonly sharedNodes: readonly string[] } {
  const fanOut = new Map<string, number>();
  const expanded = new Set<string>();
  const visit = (id: string): void => {
    const node = compositor.nodes[id];
    if (node === undefined) return;
    fanOut.set(id, (fanOut.get(id) ?? 0) + 1);
    if (expanded.has(id)) return;
    expanded.add(id);
    for (const cid of compositorChildIds(node)) visit(cid);
  };
  visit(compositor.root);
  const sharedNodes: string[] = [];
  for (const [id, count] of fanOut) {
    if (count > 1) sharedNodes.push(id);
  }
  sharedNodes.sort();
  return { fanOut, sharedNodes };
}

function boundRect(rect: PictureRect): StaticBound {
  return rect.width > 0 && rect.height > 0 ? { kind: "rect", rect } : BOUND_EMPTY;
}

function boundUnion(bounds: readonly StaticBound[]): StaticBound {
  const rects: PictureRect[] = [];
  for (let i = 0; i < bounds.length; i++) {
    const b = bounds[i]!;
    if (b.kind === "unbounded") return BOUND_UNBOUNDED;
    if (b.kind === "rect") rects.push(b.rect);
  }
  return rects.length === 0 ? BOUND_EMPTY : boundRect(rectUnion(rects));
}

function boundIntersect(a: StaticBound, b: StaticBound): StaticBound {
  if (a.kind === "empty" || b.kind === "empty") return BOUND_EMPTY;
  if (a.kind === "unbounded") return b;
  if (b.kind === "unbounded") return a;
  return boundRect(rectIntersect(a.rect, b.rect));
}

function boundExpand(b: StaticBound, outset: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number } | undefined): StaticBound {
  if (outset === undefined || b.kind !== "rect") return b;
  return boundRect(rectExpand(b.rect, outset));
}

function boundExpandUniform(b: StaticBound, margin: number): StaticBound {
  if (!(margin > 0) || b.kind !== "rect") return b;
  return boundRect(rectExpandUniform(b.rect, margin));
}

function boundShift(b: StaticBound, dx: number, dy: number): StaticBound {
  if ((dx === 0 && dy === 0) || b.kind !== "rect") return b;
  return boundRect(rectShift(b.rect, dx, dy));
}

function boundProject(b: StaticBound, m: readonly number[]): StaticBound {
  if (b.kind !== "rect") return b;
  return boundRect(projectPicture(b.rect, m));
}

function boundUnmapAxisAligned(b: StaticBound, m: readonly number[]): StaticBound {
  if (b.kind !== "rect") return b;
  return isAxisAligned2d(m) ? boundRect(unmapAxisAlignedRect(b.rect, m)) : BOUND_UNBOUNDED;
}

function staticSpatialClipRect(
  ref: PictureRect,
  clip: PictureRect | "reference" | undefined,
  clipInset: readonly [number, number, number, number] | undefined,
): PictureRect | null {
  let rect: PictureRect | null = clip === "reference"
    ? ref
    : (clip !== undefined ? { x: clip.x, y: clip.y, width: Math.max(0, clip.width), height: Math.max(0, clip.height) } : null);
  if (clipInset !== undefined) {
    const [t, r, b, l] = clipInset;
    const insetRect: PictureRect = {
      x: ref.x + ref.width * l,
      y: ref.y + ref.height * t,
      width: Math.max(0, ref.width * (1 - l - r)),
      height: Math.max(0, ref.height * (1 - t - b)),
    };
    rect = rect !== null ? rectIntersect(rect, insetRect) : insetRect;
  }
  return rect;
}

/**
 * Stage 2 Bidirectional DOD / ROI bounding-box analysis over a reachable compositor DAG:
 * - Bottom-up DOD computes a conservative upper bound of each node's non-zero pixel domain.
 * - Top-down ROI propagates the visible canvas region through crops, clips, axis-aligned remaps,
 *   and finite-kernel filter margins (`blur`, `shadow`, `alpha-mix` feather), unioning across DAG fan-out.
 * - Dynamic/animated/retained/shader-sampled nodes stay `"unbounded"`, guaranteeing zero false culls.
 */
export function analyzeCompositorStaticBounds(
  compositor: Pick<PictureCompositorDocument, "root" | "nodes">,
  canvas: { readonly width: number; readonly height: number },
  retainedNodes?: ReadonlySet<string>,
): {
  readonly dod: ReadonlyMap<string, StaticBound>;
  readonly roi: ReadonlyMap<string, StaticBound>;
  readonly culledByRoi: ReadonlySet<string>;
} {
  const { root, nodes } = compositor;
  const postOrder = compositorPostOrder(root, nodes);
  const dod = new Map<string, StaticBound>();
  const getDod = (id: string): StaticBound => dod.get(id) ?? BOUND_EMPTY;

  // 1. Bottom-up DOD pass (children before parents)
  for (let i = 0; i < postOrder.length; i++) {
    const id = postOrder[i]!;
    const node = nodes[id]!;
    const retained = retainedNodes?.has(id) === true;
    let b: StaticBound;
    switch (node.kind) {
      case "image":
      case "video":
      case "space-3d":
        b = boundRect(node.reference);
        break;
      case "canvas-leaf":
        b = boundRect(node.outset ? rectExpand(node.reference, node.outset) : node.reference);
        break;
      case "crop":
        b = retained ? BOUND_UNBOUNDED : boundIntersect(getDod(node.input), boundRect(node.rect));
        break;
      case "remap":
        b = retained ? BOUND_UNBOUNDED : boundProject(getDod(node.input), node.matrix);
        break;
      case "rgb-transfer":
      case "color-space-convert":
      case "temporal":
        b = getDod(node.input);
        break;
      case "blur": {
        const base = getDod(node.input);
        if (retained) {
          b = BOUND_UNBOUNDED;
        } else if (node.outset !== undefined) {
          b = boundExpand(base, node.outset);
        } else if (node.radiusParam !== undefined) {
          b = BOUND_UNBOUNDED;
        } else {
          b = boundExpandUniform(base, gaussianSupportMargin(node.radius));
        }
        break;
      }
      case "border":
        b = node.fitToInput ? getDod(node.input) : boundUnion([getDod(node.input), boundRect(node.reference)]);
        break;
      case "shadow": {
        const base = getDod(node.input);
        const dynamicShadow = retained
          || node.offsetParam !== undefined
          || node.offsetXParam !== undefined
          || node.offsetYParam !== undefined
          || node.blurParam !== undefined;
        if (dynamicShadow && node.outset === undefined) {
          b = BOUND_UNBOUNDED;
        } else if (dynamicShadow) {
          b = boundExpand(base, node.outset);
        } else {
          const margin = gaussianSupportMargin(node.blur);
          const shadowBound = boundExpandUniform(boundShift(base, node.offset[0], node.offset[1]), margin);
          b = boundUnion([
            base,
            shadowBound,
            node.outset !== undefined ? boundExpand(base, node.outset) : BOUND_EMPTY,
          ]);
        }
        break;
      }
      case "dissolve":
        b = boundUnion([getDod(node.outgoing), getDod(node.incoming)]);
        break;
      case "alpha-mix": {
        if (node.content !== undefined) {
          b = boundUnion([getDod(node.content), getDod(node.effect)]);
        } else {
          const hasFeather = (node.feather ?? 0) > PICTURE_GAUSSIAN_BLUR.zeroEpsilon || node.featherParam !== undefined;
          b = (node.invert || hasFeather) ? getDod(node.effect) : boundIntersect(getDod(node.effect), getDod(node.matte));
        }
        break;
      }
      case "path-mask": {
        const dynamicMask = retained
          || node.expansionParam !== undefined
          || node.featherParam !== undefined
          || node.opacityParam !== undefined
          || (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0);
        if (dynamicMask) {
          b = BOUND_UNBOUNDED;
        } else if ((node.opacity !== undefined && node.opacity <= 0) || node.shapes.length === 0) {
          b = BOUND_EMPTY;
        } else {
          const ref = node.reference;
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          let hasInvertedShape = false;
          for (const sh of node.shapes) {
            if (sh.invert) hasInvertedShape = true;
            for (const pt of sh.path.points) {
              const px = ref.x + pt.p[0] * ref.width;
              const py = ref.y + pt.p[1] * ref.height;
              if (px < minX) minX = px;
              if (py < minY) minY = py;
              if (px > maxX) maxX = px;
              if (py > maxY) maxY = py;
              if (pt.in) {
                const ix = px + pt.in[0] * ref.width, iy = py + pt.in[1] * ref.height;
                if (ix < minX) minX = ix;
                if (iy < minY) minY = iy;
                if (ix > maxX) maxX = ix;
                if (iy > maxY) maxY = iy;
              }
              if (pt.out) {
                const ox = px + pt.out[0] * ref.width, oy = py + pt.out[1] * ref.height;
                if (ox < minX) minX = ox;
                if (oy < minY) minY = oy;
                if (ox > maxX) maxX = ox;
                if (oy > maxY) maxY = oy;
              }
            }
          }
          if (!Number.isFinite(minX)) {
            b = BOUND_EMPTY;
          } else {
            let rect: PictureRect = { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
            if (hasInvertedShape) rect = rectUnion([rect, ref]);
            const pad = Math.max(0, node.expansion ?? 0) + gaussianSupportMargin(node.feather ?? 0) + 2;
            rect = rectExpandUniform(rect, pad);
            if (node.outset) rect = rectUnion([rect, rectExpand(ref, node.outset)]);
            b = boundRect(rect);
          }
        }
        break;
      }
      case "box": {
        if (isDestructiveStencilBlend(node.blendMode)) {
          b = BOUND_UNBOUNDED;
        } else if (!retained && node.opacity !== undefined && node.opacity <= 0) {
          b = BOUND_EMPTY;
        } else {
          let r = boundUnion(node.children.map(getDod));
          if (node.clip) r = boundIntersect(r, boundRect(node.reference));
          if (node.matrix) {
            r = boundProject(r, node.matrix);
          } else if (node.scale !== undefined || node.offset !== undefined) {
            const s = node.scale ?? 1;
            const [ox, oy] = node.offset ?? [0, 0];
            r = boundProject(r, mat4TranslateScale(ox, oy, s, s));
          }
          b = r;
        }
        break;
      }
      case "spatial": {
        if (!retained && node.builtinEvaluator === "nle-opacity" && node.evaluate === undefined && node.state === undefined) {
          b = getDod(node.input);
          break;
        }
        const dynamicSpatial = retained
          || node.clipRadiusParam !== undefined
          || node.builtinEvaluator !== undefined
          || node.evaluate !== undefined
          || (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0);
        if (dynamicSpatial) {
          b = BOUND_UNBOUNDED;
        } else {
          const st = node.state ?? {};
          if (st.opacity !== undefined && st.opacity <= 0) {
            b = BOUND_EMPTY;
          } else {
            let r = getDod(node.input);
            if (st.includeReference) r = boundUnion([r, boundRect(node.reference)]);
            if (st.outset) r = boundExpand(r, st.outset);
            const clipRect = staticSpatialClipRect(node.reference, st.clip, st.clipInset);
            if (clipRect !== null) r = boundIntersect(r, boundRect(clipRect));
            if (st.transform) r = boundProject(r, st.transform);
            b = r;
          }
        }
        break;
      }
      case "shader": {
        const dynamicShader = retained
          || node.evaluate !== undefined
          || node.spatial === "render"
          || node.feedback !== undefined
          || (node.aovInputs !== undefined && Object.keys(node.aovInputs).length > 0)
          || (node.temporalInputs !== undefined && Object.keys(node.temporalInputs).length > 0)
          || (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0);
        if (dynamicShader) {
          b = BOUND_UNBOUNDED;
        } else {
          const sp = node.spatial ?? {};
          const inputIds = Object.values(node.inputs);
          let r = inputIds.length === 0 ? boundRect(node.reference) : boundUnion(inputIds.map(getDod));
          if (sp.includeReference) r = boundUnion([r, boundRect(node.reference)]);
          for (const pass of node.passes) if (pass.outset) r = boundExpand(r, pass.outset);
          if (sp.outset) r = boundExpand(r, sp.outset);
          const clipRect = staticSpatialClipRect(node.reference, sp.clip, undefined);
          if (clipRect !== null) r = boundIntersect(r, boundRect(clipRect));
          if (sp.transform) r = boundProject(r, sp.transform);
          b = r;
        }
        break;
      }
    }
    dod.set(id, b);
  }

  // 2. Top-down ROI pass (reverse post-order guarantees all parents push before children read)
  const roi = new Map<string, StaticBound>();
  const pushRoi = (id: string, incoming: StaticBound): void => {
    const existing = roi.get(id);
    roi.set(id, existing === undefined ? incoming : boundUnion([existing, incoming]));
  };
  pushRoi(root, boundRect({ x: 0, y: 0, width: canvas.width, height: canvas.height }));

  const culledByRoi = new Set<string>();
  for (let i = postOrder.length - 1; i >= 0; i--) {
    const id = postOrder[i]!;
    const node = nodes[id]!;
    const retained = retainedNodes?.has(id) === true;
    const nodeRoi = roi.get(id) ?? BOUND_EMPTY;
    const nodeDod = getDod(id);
    const visible = boundIntersect(nodeDod, nodeRoi);
    const isDestructive = node.kind === "box" && isDestructiveStencilBlend(node.blendMode);

    if (visible.kind === "empty" && !retained && !isDestructive) {
      culledByRoi.add(id);
      // Do not push any ROI downward from a provably culled node.
      continue;
    }

    const effectiveRoi = retained ? BOUND_UNBOUNDED : (visible.kind === "unbounded" ? nodeRoi : visible);
    switch (node.kind) {
      case "box": {
        let childRoi: StaticBound = isDestructive ? BOUND_UNBOUNDED : effectiveRoi;
        if (childRoi.kind === "rect") {
          if (node.matrix) {
            childRoi = boundUnmapAxisAligned(childRoi, node.matrix);
          } else if (node.scale !== undefined || node.offset !== undefined) {
            const s = node.scale ?? 1;
            const [ox, oy] = node.offset ?? [0, 0];
            childRoi = s > 0 ? boundUnmapAxisAligned(childRoi, mat4TranslateScale(ox, oy, s, s)) : BOUND_UNBOUNDED;
          }
          if (node.clip) childRoi = boundIntersect(childRoi, boundRect(node.reference));
        }
        for (const cid of node.children) pushRoi(cid, childRoi);
        break;
      }
      case "crop": {
        const childRoi = retained ? BOUND_UNBOUNDED : boundIntersect(effectiveRoi, boundRect(node.rect));
        pushRoi(node.input, childRoi);
        break;
      }
      case "remap": {
        const childRoi = retained ? BOUND_UNBOUNDED : boundUnmapAxisAligned(effectiveRoi, node.matrix);
        pushRoi(node.input, childRoi);
        break;
      }
      case "color-space-convert":
        pushRoi(node.input, effectiveRoi);
        break;
      case "rgb-transfer": {
        // Clarity/sharpen can read a local neighborhood proportional to reference size (matching `eval-effects.ts`).
        const detailMargin = Math.ceil(Math.min(node.reference.width, node.reference.height) / 40) + 4;
        pushRoi(node.input, (retained || node.evaluate !== undefined || node.builtinEvaluator !== undefined) ? BOUND_UNBOUNDED : boundExpandUniform(effectiveRoi, detailMargin));
        break;
      }
      case "blur": {
        const childRoi = (retained || node.radiusParam !== undefined)
          ? BOUND_UNBOUNDED
          : boundExpandUniform(effectiveRoi, gaussianSupportMargin(node.radius));
        pushRoi(node.input, childRoi);
        break;
      }
      case "border":
        pushRoi(node.input, node.fitToInput ? BOUND_UNBOUNDED : effectiveRoi);
        break;
      case "shadow": {
        const dynamicShadow = retained
          || node.offsetParam !== undefined
          || node.offsetXParam !== undefined
          || node.offsetYParam !== undefined
          || node.blurParam !== undefined;
        if (dynamicShadow) {
          pushRoi(node.input, BOUND_UNBOUNDED);
        } else {
          const margin = gaussianSupportMargin(node.blur);
          const casterRoi = boundExpandUniform(boundShift(effectiveRoi, -node.offset[0], -node.offset[1]), margin);
          pushRoi(node.input, boundUnion([effectiveRoi, casterRoi]));
        }
        break;
      }
      case "dissolve":
        pushRoi(node.outgoing, effectiveRoi);
        pushRoi(node.incoming, effectiveRoi);
        break;
      case "alpha-mix": {
        if (node.content !== undefined) pushRoi(node.content, effectiveRoi);
        pushRoi(node.effect, effectiveRoi);
        const matteRoi = node.featherParam !== undefined
          ? BOUND_UNBOUNDED
          : boundExpandUniform(effectiveRoi, gaussianSupportMargin(node.feather ?? 0));
        pushRoi(node.matte, matteRoi);
        break;
      }
      case "spatial": {
        if (!retained && node.builtinEvaluator === "nle-opacity" && node.evaluate === undefined && node.state === undefined) {
          pushRoi(node.input, effectiveRoi);
          break;
        }
        const dynamicSpatial = retained
          || node.clipRadiusParam !== undefined
          || node.builtinEvaluator !== undefined
          || node.evaluate !== undefined
          || (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0);
        if (dynamicSpatial) {
          pushRoi(node.input, BOUND_UNBOUNDED);
        } else {
          const st = node.state ?? {};
          let childRoi = st.transform ? boundUnmapAxisAligned(effectiveRoi, st.transform) : effectiveRoi;
          const clipRect = staticSpatialClipRect(node.reference, st.clip, st.clipInset);
          if (clipRect !== null) childRoi = boundIntersect(childRoi, boundRect(clipRect));
          pushRoi(node.input, childRoi);
        }
        break;
      }
      case "temporal":
        // Subframe motion inside `input` can sweep pixels into `effectiveRoi`; keep child ROI unbounded unless static.
        pushRoi(node.input, node.contract.temporal === "static" ? effectiveRoi : BOUND_UNBOUNDED);
        break;
      case "shader": {
        const canBoundShaderRoi = !retained
          && node.inputMargin !== undefined
          && node.feedback === undefined
          && node.evaluate === undefined
          && node.spatial !== "render"
          && (node.aovInputs === undefined || Object.keys(node.aovInputs).length === 0)
          && (node.temporalInputs === undefined || Object.keys(node.temporalInputs).length === 0);
        if (canBoundShaderRoi) {
          const sp = node.spatial ?? {};
          let inRoi = sp.transform ? boundUnmapAxisAligned(effectiveRoi, sp.transform) : effectiveRoi;
          inRoi = boundExpand(inRoi, node.inputMargin);
          for (const cid of Object.values(node.inputs)) pushRoi(cid, inRoi);
        } else {
          for (const cid of Object.values(node.inputs)) pushRoi(cid, BOUND_UNBOUNDED);
        }
        break;
      }
      case "space-3d":
        // 3D camera spaces may sample any UV across their projected surfaces.
        for (const cid of Object.values(node.inputs)) pushRoi(cid, BOUND_UNBOUNDED);
        break;
      case "canvas-leaf":
        if (node.inputs !== undefined) {
          for (const cid of Object.values(node.inputs)) pushRoi(cid, BOUND_UNBOUNDED);
        }
        break;
      case "image":
      case "video":
      case "path-mask":
        break;
    }
  }

  return { dod, roi, culledByRoi };
}

export { rectEmpty };

/**
 * Stage 2 static pass: compute per-video-source worst-case temporal window budgets across nested
 * `echo` / `shutter` temporal operators and `frame-blend` reconstruction so Stage 3/4 sizes
 * WebCodecs decoded-frame rings accurately with zero unnecessary VRAM bloat or decoder resets.
 */
export type CanonicalNodeEntryInfo = {
  readonly setup?: number;
  readonly prepare?: number;
  readonly data?: unknown;
  readonly resources: Readonly<Record<string, string>>;
  readonly sourceTime?: number;
};

export type CanonicalNodeTransferInfo = {
  readonly linear?: unknown;
  readonly correction?: unknown;
  readonly detail?: unknown;
  readonly lut?: { readonly table: number; readonly amount: number } | undefined;
};

export type CanonicalNodePayloadContext = {
  readonly includeNodeId?: boolean;
  readonly spans?: readonly PictureFrameSpan[];
  readonly artifactByUrl: ReadonlyMap<string, unknown>;
  readonly evaluators: readonly string[];
  readonly shaders: readonly string[];
  readonly transfers?: readonly CanonicalNodeTransferInfo[];
  readonly lutHashes: readonly string[];
  readonly setups?: readonly string[];
  readonly entry?: CanonicalNodeEntryInfo;
  readonly videoPayload: (node: Extract<PictureCompositorNode, { readonly kind: "video" }>) => unknown;
  readonly temporalShutterValue?: (node: Extract<PictureCompositorNode, { readonly kind: "temporal" }>) => unknown;
  readonly childRef?: (childId: string) => string;
  readonly extraTiming?: unknown;
};

/**
 * Single-source-of-truth canonical structural encoding for any `PictureCompositorNode`,
 * shared across Stage 2 DAG CSE and frame-level segment signatures (`seg-...`).
 */
export function canonicalCompositorNodePayload(
  id: string,
  node: PictureCompositorNode,
  ctx: CanonicalNodePayloadContext,
): unknown {
  const tag = ctx.includeNodeId ? id : null;
  const spans = ctx.spans;
  const childRef = ctx.childRef;
  const timing = ctx.extraTiming;
  switch (node.kind) {
    case "box":
      return [
        "box", tag, node.reference, spans, node.clip, node.offset, node.scale, node.matrix, node.blendMode, node.opacity, node.isolate,
        childRef ? node.children.map(childRef) : null,
      ];
    case "crop":
      return ["crop", tag, node.reference, spans, node.rect, childRef ? childRef(node.input) : null];
    case "remap":
      return ["remap", tag, node.reference, spans, node.matrix, childRef ? childRef(node.input) : null];
    case "image":
      return ["image", tag, node.reference, spans, ctx.artifactByUrl.get(node.url) ?? node.url, node.picture ?? null];
    case "video":
      return ["video", tag, node.reference, spans, ctx.videoPayload(node)];
    case "canvas-leaf": {
      const entry = ctx.entry;
      const resources = entry === undefined
        ? null
        : Object.entries(entry.resources)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, url]) => [k, ctx.artifactByUrl.get(url) ?? url]);
      return [
        "canvas-leaf", tag, node.reference, spans, node.outset, node.temporal, node.animatedParams,
        entry?.prepare === undefined ? undefined : ctx.setups?.[entry.prepare],
        entry?.setup === undefined ? undefined : ctx.setups?.[entry.setup],
        entry?.data, resources, timing,
        childRef && node.inputs !== undefined
          ? Object.entries(node.inputs).sort(([a], [b]) => a.localeCompare(b)).map(([k, cid]) => [k, childRef(cid)])
          : null,
      ];
    }
    case "rgb-transfer": {
      const transfer = ctx.transfers?.[node.transfer];
      return [
        "rgb-transfer", tag, node.reference, spans,
        transfer === undefined
          ? undefined
          : {
              ...transfer,
              lut: transfer.lut === undefined ? undefined : { hash: ctx.lutHashes[transfer.lut.table], amount: transfer.lut.amount },
            },
        node.builtinEvaluator,
        node.evaluate === undefined ? undefined : ctx.evaluators[node.evaluate],
        node.data, node.animatedParams, node.inputSpace, node.outputSpace, timing,
        childRef ? childRef(node.input) : null,
      ];
    }
    case "color-space-convert":
      return ["color-space-convert", tag, node.reference, spans, node.direction, childRef ? childRef(node.input) : null];
    case "spatial":
      return [
        "spatial", tag, node.reference, spans, node.state, node.clipRadiusParam,
        node.builtinEvaluator,
        node.evaluate === undefined ? undefined : ctx.evaluators[node.evaluate],
        node.data, node.animatedParams, timing,
        childRef ? childRef(node.input) : null,
      ];
    case "temporal":
      return [
        "temporal", tag, node.reference, spans, node.samples,
        ctx.temporalShutterValue ? ctx.temporalShutterValue(node) : node.span,
        node.semantics, node.anchor, node.weights, node.decay, node.mode,
        childRef ? childRef(node.input) : null,
      ];
    case "alpha-mix":
      return [
        "alpha-mix", tag, node.reference, spans, node.mode, node.invert,
        node.feather, node.featherParam, node.opacity, node.opacityParam, node.opacityScale, node.animatedParams, timing,
        childRef ? (node.content === undefined ? null : childRef(node.content)) : null,
        childRef ? childRef(node.effect) : null,
        childRef ? childRef(node.matte) : null,
      ];
    case "blur":
      return ["blur", tag, node.reference, spans, node.radius, node.radiusParam, node.outset, node.animatedParams, timing, childRef ? childRef(node.input) : null];
    case "border":
      return ["border", tag, node.reference, spans, node.color, node.colorParam, node.width, node.widthParam, node.fitToInput === true, node.animatedParams, timing, childRef ? childRef(node.input) : null];
    case "shadow":
      return [
        "shadow", tag, node.reference, spans,
        node.color, node.colorParam, node.opacity, node.opacityParam, node.opacityScale,
        node.offset, node.offsetParam, node.offsetXParam, node.offsetYParam,
        node.blur, node.blurParam, node.outset, node.animatedParams, timing,
        childRef ? childRef(node.input) : null,
      ];
    case "dissolve":
      return [
        "dissolve", tag, node.reference, spans, node.easing, node.duration, node.progressControl,
        node.progress, node.progressParam, node.animatedParams, timing,
        childRef ? childRef(node.outgoing) : null,
        childRef ? childRef(node.incoming) : null,
      ];
    case "path-mask":
      return [
        "path-mask", tag, node.reference, spans, node.shapes,
        node.expansion, node.expansionParam, node.feather, node.featherParam,
        node.opacity, node.opacityParam, node.opacityScale, node.outset, node.animatedParams, timing,
      ];
    case "shader": {
      const resources = node.resources === undefined
        ? null
        : Object.entries(node.resources)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, url]) => [k, ctx.artifactByUrl.get(url) ?? url]);
      return [
        "shader", tag, node.reference, spans, node.uniforms, node.uniformBindings, node.animatedParams,
        node.temporalInputs, node.aovInputs, node.feedback, node.inputMargin, node.bypassWhen, node.optionalInputs,
        node.spatial, node.precision,
        node.workingColorSpace,
        node.inputEncodings,
        resources,
        node.passes.map(pass => [
          pass.id, "fragment", pass.inputs, pass.samplers, pass.uniforms,
          pass.scale, pass.outset, pass.precision, pass.mipmapped, ctx.shaders[pass.shader],
        ]),
        node.evaluate === undefined ? undefined : ctx.evaluators[node.evaluate],
        node.data, timing,
        childRef ? Object.entries(node.inputs).sort(([a], [b]) => a.localeCompare(b)).map(([k, cid]) => [k, childRef(cid)]) : null,
      ];
    }
    case "space-3d":
      return [
        "space-3d", tag, node.reference, spans, node.surfaces, node.animatedParams,
        node.builtinEvaluator,
        node.evaluate === undefined ? undefined : ctx.evaluators[node.evaluate],
        node.data, timing,
        childRef ? Object.entries(node.inputs).sort(([a], [b]) => a.localeCompare(b)).map(([k, cid]) => [k, childRef(cid)]) : null,
      ];
  }
}

export function analyzeCompositorVideoTemporalBudgets(
  compositor: Pick<PictureCompositorDocument, "root" | "nodes">,
  videoSources: readonly PictureVideoSource[] | undefined,
  frameRate: { readonly numerator: number; readonly denominator: number },
): Readonly<Record<string, PictureVideoTemporalBudget>> | undefined {
  if (videoSources === undefined || videoSources.length === 0) return undefined;
  const maxSpanBySource = new Map<string, number>();
  const maxAccByNode = new Map<string, number>();
  const visiting = new Set<string>();
  const walk = (id: string, accSpan: number): void => {
    const node = compositor.nodes[id];
    if (node === undefined) return;
    if (node.kind === "video") {
      const prev = maxSpanBySource.get(node.sourceId) ?? 0;
      if (accSpan > prev) maxSpanBySource.set(node.sourceId, accSpan);
      return;
    }
    const best = maxAccByNode.get(id);
    if (best !== undefined && accSpan <= best) return;
    if (visiting.has(id)) return;
    maxAccByNode.set(id, accSpan);
    visiting.add(id);
    if (node.kind === "temporal") {
      const radius = temporalOperatorFrameRadius(node, frameRate);
      walk(node.input, accSpan + radius.back + radius.fwd);
    } else if (node.kind === "shader") {
      const shSupport = shaderNodeTemporalSupport(node, frameRate);
      for (const [inputName, cid] of Object.entries(node.inputs)) {
        const inputRad = shSupport.statelessForInput(inputName);
        walk(cid, accSpan + inputRad.back + inputRad.fwd);
      }
    } else {
      for (const cid of compositorChildIds(node)) walk(cid, accSpan);
    }
    visiting.delete(id);
  };
  walk(compositor.root, 0);

  const outputFps = frameRate.numerator / frameRate.denominator;
  const budgets: Record<string, PictureVideoTemporalBudget> = Object.create(null);
  let count = 0;

  for (const src of videoSources) {
    const temporalSpan = maxSpanBySource.get(src.id) ?? 0;
    const isPairedRecon = src.reconstruction?.kind === "frame-blend" || src.reconstruction?.kind === "optical-flow";
    if (temporalSpan <= 0 && !isPairedRecon) continue;

    const maxSampleSpanFrames = Math.ceil(temporalSpan) + (isPairedRecon ? 1 : 0);
    const speed = pictureTimeMapSpeedBounds(src.sourceTime);
    const srcFps = src.sourceFrameRate && src.sourceFrameRate.denominator > 0
      ? src.sourceFrameRate.numerator / src.sourceFrameRate.denominator
      : outputFps;
    let maxDeltaSec = (speed.max * maxSampleSpanFrames) / Math.max(1, outputFps);
    if (speed.hasWrap && speed.maxWrapSpanSec !== undefined && speed.maxWrapSpanSec > 0) {
      maxDeltaSec = Math.max(maxDeltaSec, speed.maxWrapSpanSec);
    }
    if (isPairedRecon) {
      maxDeltaSec = Math.max(maxDeltaSec, 2 / Math.max(1, Math.min(outputFps, srcFps)));
    }

    const maxRetainBehindUs = Math.min(8_000_000, Math.max(300_000, Math.ceil(maxDeltaSec * 1e6) + 300_000));
    budgets[src.id] = { maxSampleSpanFrames, maxRetainBehindUs };
    count += 1;
  }

  return count > 0 ? budgets : undefined;
}
