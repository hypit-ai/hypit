import type { PictureCompositorDocument, PictureCompositorNode } from "./gpu-compositor.js";
import type { HtmlPictureDocument } from "./picture-program.js";
import { htmlArtifactUrl } from "./program.js";
import type { HtmlArtifact, HtmlFrameSpan, HtmlVideoSource } from "./types.js";

function hash128(text: string): string {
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

function isIdentityMat4(m: readonly number[]): boolean {
  if (m.length !== 16) return false;
  return Math.abs(m[0]! - 1) < 1e-9 && Math.abs(m[1]!) < 1e-9 && Math.abs(m[2]!) < 1e-9 && Math.abs(m[3]!) < 1e-9
    && Math.abs(m[4]!) < 1e-9 && Math.abs(m[5]! - 1) < 1e-9 && Math.abs(m[6]!) < 1e-9 && Math.abs(m[7]!) < 1e-9
    && Math.abs(m[8]!) < 1e-9 && Math.abs(m[9]!) < 1e-9 && Math.abs(m[10]! - 1) < 1e-9 && Math.abs(m[11]!) < 1e-9
    && Math.abs(m[12]!) < 1e-9 && Math.abs(m[13]!) < 1e-9 && Math.abs(m[14]!) < 1e-9 && Math.abs(m[15]! - 1) < 1e-9;
}

function multiplyMat4(a: readonly number[], b: readonly number[]): readonly number[] {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col += 1) {
    const c = col * 4;
    const b0 = b[c]!, b1 = b[c + 1]!, b2 = b[c + 2]!, b3 = b[c + 3]!;
    out[c] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[c + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[c + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[c + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

/** True iff every frame covered by `inner` is also covered by `outer`. */
function spansCover(outer: readonly HtmlFrameSpan[] | undefined, inner: readonly HtmlFrameSpan[] | undefined): boolean {
  if (inner === undefined || inner.length === 0) return true;
  if (outer === undefined || outer.length === 0) return false;
  let outerIdx = 0;
  for (const span of inner) {
    let cursor = span.startFrame;
    while (cursor < span.endFrameExclusive) {
      while (outerIdx < outer.length && outer[outerIdx]!.endFrameExclusive <= cursor) outerIdx += 1;
      const candidate = outer[outerIdx];
      if (candidate === undefined || candidate.startFrame > cursor) return false;
      cursor = Math.min(span.endFrameExclusive, candidate.endFrameExclusive);
    }
  }
  return true;
}

function isDestructiveStencilBlend(mode: string | undefined): boolean {
  return mode === "stencil-alpha" || mode === "stencil-luma";
}

function isPassThroughBox(node: Extract<PictureCompositorNode, { readonly kind: "box" }>): boolean {
  if (node.children.length !== 1) return false;
  if (node.opacity !== undefined && node.opacity < 1 - 1e-9) return false;
  if (node.blendMode !== undefined && node.blendMode !== "normal") return false;
  if (node.isolate === true) return false;
  if (node.clip === true) return false;
  if (node.matrix !== undefined && !isIdentityMat4(node.matrix)) return false;
  if (node.scale !== undefined && Math.abs(node.scale - 1) >= 1e-9) return false;
  if (node.offset !== undefined && (Math.abs(node.offset[0]) >= 1e-9 || Math.abs(node.offset[1]) >= 1e-9)) return false;
  return true;
}

function compositorChildIds(node: PictureCompositorNode): readonly string[] {
  switch (node.kind) {
    case "box": return node.children;
    case "crop":
    case "remap":
    case "rgb-transfer":
    case "spatial":
    case "temporal":
    case "blur":
    case "border":
    case "shadow": return [node.input];
    case "dissolve": return [node.outgoing, node.incoming];
    case "alpha-mask": return [node.content, node.matte];
    case "alpha-mix": return [node.content, node.effect, node.matte];
    case "shader": return Object.values(node.inputs);
    case "canvas-leaf": return node.inputs === undefined ? [] : Object.values(node.inputs);
    default: return [];
  }
}

export type OptimizePictureGraphInput = {
  readonly compositor: PictureCompositorDocument;
  readonly spans: Readonly<Record<string, readonly HtmlFrameSpan[]>>;
  readonly transfers?: readonly HtmlPictureDocument["transfers"][number][];
  readonly lutTables?: readonly HtmlPictureDocument["lutTables"][number][];
  readonly entries?: readonly HtmlPictureDocument["entries"][number][];
  readonly setups?: readonly string[];
  readonly htmlNodes?: Readonly<Record<string, { readonly html: string }>>;
  readonly styles?: Readonly<Record<string, string>>;
  readonly artifacts?: readonly HtmlArtifact[];
  readonly videoSources?: readonly HtmlVideoSource[];
};

/**
 * Pure Stage 2 IR -> IR graph optimizer shared identically across preview, segment cache, and export:
 * - Folds identity `remap` nodes and redundant pass-through `box` wrappers when frame spans permit;
 * - Composes consecutive `remap` matrices into one 4x4 transform;
 * - Prunes dead (zero-opacity / empty-span) children and unreachable compositor nodes;
 * - Computes static execution metadata (`usesBackdropBlend`, `canRenderDirectToScreen`, per-node `subtreeSignatures`).
 */
export function optimizePictureGraph(input: OptimizePictureGraphInput): PictureCompositorDocument {
  const { compositor, spans } = input;
  const working: Record<string, PictureCompositorNode> = { ...compositor.nodes };
  const resolved = new Map<string, string>();
  const visiting = new Set<string>();

  const isDeadNode = (id: string): boolean => {
    const nodeSpans = spans[id];
    if (nodeSpans === undefined || nodeSpans.length === 0) return true;
    const node = working[id];
    if (node === undefined) return true;
    if (node.kind === "box") {
      if (isDestructiveStencilBlend(node.blendMode)) return false;
      if (node.opacity !== undefined && node.opacity <= 0) return true;
      if (node.children.length === 0) return true;
    }
    return false;
  };

  // Memoized check: does a subgraph contain any non-normal blend mode requiring group isolation?
  const subtreeUsesBlend = new Map<string, boolean>();
  const blendVisiting = new Set<string>();
  const hasBackdropBlendInSubtree = (id: string): boolean => {
    const cached = subtreeUsesBlend.get(id);
    if (cached !== undefined) return cached;
    if (blendVisiting.has(id)) return false;
    const node = working[id];
    if (node === undefined) return false;
    blendVisiting.add(id);
    let found = node.kind === "box" && node.blendMode !== undefined && node.blendMode !== "normal";
    if (!found) {
      for (const cid of compositorChildIds(node)) {
        if (hasBackdropBlendInSubtree(cid)) { found = true; break; }
      }
    }
    blendVisiting.delete(id);
    subtreeUsesBlend.set(id, found);
    return found;
  };

  const simplify = (id: string): string => {
    const existing = resolved.get(id);
    if (existing !== undefined) return existing;
    if (visiting.has(id)) return id;
    const raw = working[id];
    if (raw === undefined) {
      resolved.set(id, id);
      return id;
    }
    visiting.add(id);

    let next: PictureCompositorNode = raw;
    switch (raw.kind) {
      case "box": {
        const nodeSpans = spans[id];
        if ((!isDestructiveStencilBlend(raw.blendMode) && raw.opacity !== undefined && raw.opacity <= 0)
          || nodeSpans === undefined || nodeSpans.length === 0) {
          next = { ...raw, children: [] };
        } else {
          const nextChildren: string[] = [];
          for (const cid of raw.children) {
            const simplifiedChild = simplify(cid);
            if (!isDeadNode(simplifiedChild)) nextChildren.push(simplifiedChild);
          }
          const needsIsolate = raw.isolate === true && nextChildren.some(cid => hasBackdropBlendInSubtree(cid));
          if (raw.isolate === true && !needsIsolate) {
            const { isolate: _stripped, ...rest } = raw;
            next = { ...rest, children: nextChildren };
          } else {
            next = { ...raw, children: nextChildren };
          }
        }
        working[id] = next;
        subtreeUsesBlend.delete(id);
        if (next.kind === "box" && isPassThroughBox(next)) {
          const sole = next.children[0]!;
          if (spansCover(spans[id], spans[sole])) {
            visiting.delete(id);
            resolved.set(id, sole);
            return sole;
          }
        }
        break;
      }
      case "crop": {
        const nextInput = simplify(raw.input);
        next = nextInput === raw.input ? raw : { ...raw, input: nextInput };
        working[id] = next;
        break;
      }
      case "remap": {
        const nextInput = simplify(raw.input);
        const childNode = working[nextInput];
        if (isIdentityMat4(raw.matrix) && spansCover(spans[id], spans[nextInput])) {
          visiting.delete(id);
          resolved.set(id, nextInput);
          return nextInput;
        }
        if (
          childNode !== undefined
          && childNode.kind === "remap"
          && spansCover(spans[id], spans[nextInput])
          && spansCover(spans[nextInput], spans[childNode.input])
        ) {
          const composed = multiplyMat4(raw.matrix, childNode.matrix);
          if (isIdentityMat4(composed)) {
            visiting.delete(id);
            resolved.set(id, childNode.input);
            return childNode.input;
          }
          next = { ...raw, input: childNode.input, matrix: composed };
          working[id] = next;
        } else if (nextInput !== raw.input) {
          next = { ...raw, input: nextInput };
          working[id] = next;
        }
        break;
      }
      case "rgb-transfer":
      case "spatial":
      case "temporal":
      case "blur":
      case "border":
      case "shadow": {
        const nextInput = simplify(raw.input);
        if (nextInput !== raw.input) {
          next = { ...raw, input: nextInput };
          working[id] = next;
        }
        break;
      }
      case "dissolve": {
        const nextOutgoing = simplify(raw.outgoing);
        const nextIncoming = simplify(raw.incoming);
        if (nextOutgoing !== raw.outgoing || nextIncoming !== raw.incoming) {
          next = { ...raw, outgoing: nextOutgoing, incoming: nextIncoming };
          working[id] = next;
        }
        break;
      }
      case "alpha-mask": {
        const nextContent = simplify(raw.content);
        const nextMatte = simplify(raw.matte);
        if (nextContent !== raw.content || nextMatte !== raw.matte) {
          next = { ...raw, content: nextContent, matte: nextMatte };
          working[id] = next;
        }
        break;
      }
      case "alpha-mix": {
        const nextContent = simplify(raw.content);
        const nextEffect = simplify(raw.effect);
        const nextMatte = simplify(raw.matte);
        if (nextContent !== raw.content || nextEffect !== raw.effect || nextMatte !== raw.matte) {
          next = { ...raw, content: nextContent, effect: nextEffect, matte: nextMatte };
          working[id] = next;
        }
        break;
      }
      case "shader": {
        let changed = false;
        const nextInputs: Record<string, string> = {};
        for (const [name, cid] of Object.entries(raw.inputs)) {
          const sc = simplify(cid);
          if (sc !== cid) changed = true;
          nextInputs[name] = sc;
        }
        if (changed) {
          next = { ...raw, inputs: nextInputs };
          working[id] = next;
        }
        break;
      }
      case "canvas-leaf": {
        if (raw.inputs !== undefined) {
          let changed = false;
          const nextInputs: Record<string, string> = {};
          for (const [name, cid] of Object.entries(raw.inputs)) {
            const sc = simplify(cid);
            if (sc !== cid) changed = true;
            nextInputs[name] = sc;
          }
          if (changed) {
            next = { ...raw, inputs: nextInputs };
            working[id] = next;
          }
        }
        break;
      }
      default:
        break;
    }

    visiting.delete(id);
    resolved.set(id, id);
    return id;
  };

  const nextRoot = simplify(compositor.root);

  // Reachability pruning + static execution flags
  const prunedNodes: Record<string, PictureCompositorNode> = {};
  let usesBackdropBlend = false;
  let hasHtmlLeaf = false;
  let hasCanvasLeaf = false;
  const collect = (id: string): void => {
    if (prunedNodes[id] !== undefined) return;
    const node = working[id];
    if (node === undefined) return;
    prunedNodes[id] = node;
    if (node.kind === "box" && node.blendMode !== undefined && node.blendMode !== "normal") {
      usesBackdropBlend = true;
    }
    if (node.kind === "html-leaf") {
      hasHtmlLeaf = true;
    }
    if (node.kind === "canvas-leaf") {
      hasCanvasLeaf = true;
    }
    for (const cid of compositorChildIds(node)) collect(cid);
  };
  collect(nextRoot);

  // Content-addressed subtree signatures (bottom-up memoized across DAG)
  const artifactByUrl = new Map((input.artifacts ?? []).map(artifact => [
    htmlArtifactUrl(artifact.id),
    { address: artifact.resource.address, mediaType: artifact.resource.mediaType, size: artifact.resource.size },
  ] as const));
  const videoById = new Map((input.videoSources ?? []).map(source => [source.id, source] as const));
  const entryById = new Map((input.entries ?? []).map(entry => [entry.id, entry] as const));
  const lutHashes = (input.lutTables ?? []).map(table => {
    const data = table.rgb;
    const step = Math.max(1, Math.floor(data.length / 256));
    let sample = `${table.size}:${data.length}:`;
    for (let i = 0; i < data.length; i += step) sample += data[i];
    return hash128(sample);
  });

  const subtreeSignatures: Record<string, string> = {};
  const sigVisiting = new Set<string>();
  const computeSubtreeSig = (id: string): string => {
    const cached = subtreeSignatures[id];
    if (cached !== undefined) return cached;
    if (sigVisiting.has(id)) return `cycle:${id}`;
    const node = prunedNodes[id];
    if (node === undefined) return "missing";
    sigVisiting.add(id);

    let payload: unknown;
    switch (node.kind) {
      case "box":
        payload = [
          "box", node.reference, spans[id], node.clip, node.offset, node.scale, node.matrix, node.blendMode, node.opacity, node.isolate,
          node.children.map(computeSubtreeSig),
        ];
        break;
      case "crop":
        payload = ["crop", node.reference, spans[id], node.rect, computeSubtreeSig(node.input)];
        break;
      case "remap":
        payload = ["remap", node.reference, spans[id], node.matrix, computeSubtreeSig(node.input)];
        break;
      case "image":
        payload = ["image", node.reference, spans[id], artifactByUrl.get(node.url) ?? node.url, node.picture ?? null];
        break;
      case "video": {
        const src = videoById.get(node.sourceId);
        payload = [
          "video", node.reference, spans[id],
          src?.assetPath ?? src?.resource.address, src?.streamIndex, src?.presentationStart,
          src?.interpretation, src?.reconstruction,
          src === undefined ? null : [src.sourceFrames.length, src.sourceFrames[0], src.sourceFrames[src.sourceFrames.length >> 1], src.sourceFrames.at(-1)],
        ];
        break;
      }
      case "html-leaf": {
        const entry = entryById.get(id);
        payload = [
          "html-leaf", node.reference, spans[id], node.hasSetup, node.outset, node.temporal, node.animatedParams,
          input.htmlNodes?.[id]?.html, input.styles?.[id],
          entry?.setup === undefined ? undefined : input.setups?.[entry.setup],
          entry?.data,
          entry?.resources === undefined ? null : Object.entries(entry.resources).sort(([a], [b]) => a.localeCompare(b)).map(([k, url]) => [k, artifactByUrl.get(url) ?? url]),
        ];
        break;
      }
      case "canvas-leaf": {
        const entry = entryById.get(id);
        const firstFrame = spans[id]?.[0]?.startFrame;
        const lastFrame = spans[id]?.at(-1)?.endFrameExclusive;
        payload = [
          "canvas-leaf", node.reference, spans[id], node.temporal, node.animatedParams,
          entry?.prepare === undefined ? undefined : input.setups?.[entry.prepare],
          entry?.setup === undefined ? undefined : input.setups?.[entry.setup],
          entry?.data,
          entry?.resources === undefined ? null : Object.entries(entry.resources).sort(([a], [b]) => a.localeCompare(b)).map(([k, url]) => [k, artifactByUrl.get(url) ?? url]),
          entry?.sourceTimes === undefined ? null : [
            Object.keys(entry.sourceTimes).length,
            firstFrame === undefined ? undefined : entry.sourceTimes[firstFrame],
            lastFrame === undefined ? undefined : entry.sourceTimes[lastFrame - 1],
          ],
          node.inputs === undefined ? null : Object.entries(node.inputs).sort(([a], [b]) => a.localeCompare(b)).map(([k, cid]) => [k, computeSubtreeSig(cid)]),
        ];
        break;
      }
      case "rgb-transfer": {
        const transfer = input.transfers?.[node.transfer];
        payload = [
          "rgb-transfer", node.reference, spans[id],
          transfer === undefined ? undefined : { ...transfer, lut: transfer.lut === undefined ? undefined : { hash: lutHashes[transfer.lut.table], amount: transfer.lut.amount } },
          node.evaluate === undefined ? undefined : compositor.evaluators[node.evaluate],
          node.data, node.animatedParams, computeSubtreeSig(node.input),
        ];
        break;
      }
      case "spatial":
        payload = [
          "spatial", node.reference, spans[id], node.state,
          node.evaluate === undefined ? undefined : compositor.evaluators[node.evaluate],
          node.data, node.animatedParams, computeSubtreeSig(node.input),
        ];
        break;
      case "temporal":
        payload = [
          "temporal", node.reference, spans[id], node.samples, node.shutter, node.anchor, node.weights, node.decay, node.mode,
          computeSubtreeSig(node.input),
        ];
        break;
      case "alpha-mask":
        payload = [
          "alpha-mask", node.reference, spans[id], node.mode, node.invert,
          node.feather, node.featherParam, node.opacity, node.opacityParam, node.opacityScale, node.animatedParams,
          computeSubtreeSig(node.content), computeSubtreeSig(node.matte),
        ];
        break;
      case "alpha-mix":
        payload = [
          "alpha-mix", node.reference, spans[id], node.mode, node.invert,
          node.feather, node.featherParam, node.opacity, node.opacityParam, node.opacityScale, node.animatedParams,
          computeSubtreeSig(node.content), computeSubtreeSig(node.effect), computeSubtreeSig(node.matte),
        ];
        break;
      case "blur":
        payload = [
          "blur", node.reference, spans[id], node.radius, node.radiusParam, node.animatedParams,
          computeSubtreeSig(node.input),
        ];
        break;
      case "border":
        payload = [
          "border", node.reference, spans[id], node.color, node.colorParam, node.width, node.widthParam, node.animatedParams,
          computeSubtreeSig(node.input),
        ];
        break;
      case "shadow":
        payload = [
          "shadow", node.reference, spans[id],
          node.color, node.colorParam, node.opacity, node.opacityParam, node.opacityScale,
          node.offset, node.offsetParam, node.offsetXParam, node.offsetYParam,
          node.blur, node.blurParam, node.outset, node.animatedParams,
          computeSubtreeSig(node.input),
        ];
        break;
      case "dissolve":
        payload = [
          "dissolve", node.reference, spans[id], node.easing, node.durationSeconds, node.progressControl,
          computeSubtreeSig(node.outgoing), computeSubtreeSig(node.incoming),
        ];
        break;
      case "path-mask":
        payload = [
          "path-mask", node.reference, spans[id], node.shapes,
          node.expansion, node.expansionParam, node.feather, node.featherParam,
          node.opacity, node.opacityParam, node.opacityScale, node.outset, node.animatedParams,
        ];
        break;
      case "shader":
        payload = [
          "shader", node.reference, spans[id], node.uniforms, node.uniformBindings, node.animatedParams, node.spatial, node.precision,
          node.passes.map(pass => [pass.id, pass.inputs, pass.scale, pass.outset, pass.precision, compositor.shaders[pass.shader]]),
          node.evaluate === undefined ? undefined : compositor.evaluators[node.evaluate],
          node.data,
          Object.entries(node.inputs).sort(([a], [b]) => a.localeCompare(b)).map(([k, cid]) => [k, computeSubtreeSig(cid)]),
        ];
        break;
    }

    const sig = "sub-" + hash128(JSON.stringify(payload));
    subtreeSignatures[id] = sig;
    sigVisiting.delete(id);
    return sig;
  };
  computeSubtreeSig(nextRoot);

  return {
    ...compositor,
    root: nextRoot,
    nodes: prunedNodes,
    usesBackdropBlend,
    canRenderDirectToScreen: !usesBackdropBlend && !hasHtmlLeaf && !hasCanvasLeaf,
    subtreeSignatures,
  };
}
