import {
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalZero,
  type LocalTemporalDomain,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import { assertIdentity } from "../../index.js";
import {
  assertSpatialMap,
  assertSpatialRegion,
  sameSpatialDomain,
  type LocalSpatialDomain,
  type SpatialRegion,
} from "./spatial.js";
import type { CompilationGraph, PictureGraph, PictureNode, PictureNodeId } from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertRange(value: TemporalRange, domain: LocalTemporalDomain, label: string): void {
  assertExactTemporalValue(value.start, `${label}.start`);
  assertExactTemporalValue(value.end, `${label}.end`);
  assert(compareExactTemporalValues(value.start, value.end) < 0, `${label} must be non-empty.`);
  assert(compareExactTemporalValues(value.start, exactTemporalZero()) >= 0
    && compareExactTemporalValues(value.end, domain.duration) <= 0,
  `${label} lies outside Programme domain ${domain.id}.`);
}

export type Stage1PictureNodeKind = PictureNode["kind"];
export type Stage1PictureNodeOf<K extends Stage1PictureNodeKind> = Extract<PictureNode, { readonly kind: K }>;

export type Stage1PictureNodeDescriptor<K extends Stage1PictureNodeKind> = {
  readonly inputs: (node: Stage1PictureNodeOf<K>) => readonly string[];
  readonly occurrence?: (node: Stage1PictureNodeOf<K>) => string | undefined;
};

const EMPTY_STAGE1_INPUTS: readonly string[] = [];
const singleStage1Input = <K extends "restrict" | "crop" | "remap" | "composite" | "rgb-transfer" | "color-space-convert" | "spatial" | "temporal" | "blur" | "border" | "shadow">(): Stage1PictureNodeDescriptor<K> => ({
  inputs: node => [(node as { readonly input: string }).input],
});

/** Single authoritative Stage-1 `PictureNode` structural descriptor table. */
export const STAGE1_PICTURE_NODE_DESCRIPTORS: {
  readonly [K in Stage1PictureNodeKind]: Stage1PictureNodeDescriptor<K>;
} = {
  transparent: { inputs: () => EMPTY_STAGE1_INPUTS },
  use: { inputs: () => EMPTY_STAGE1_INPUTS, occurrence: node => node.occurrence },
  composition: { inputs: () => EMPTY_STAGE1_INPUTS },
  "path-mask": { inputs: () => EMPTY_STAGE1_INPUTS },
  restrict: singleStage1Input<"restrict">(),
  crop: singleStage1Input<"crop">(),
  remap: singleStage1Input<"remap">(),
  composite: singleStage1Input<"composite">(),
  "rgb-transfer": singleStage1Input<"rgb-transfer">(),
  "color-space-convert": singleStage1Input<"color-space-convert">(),
  spatial: singleStage1Input<"spatial">(),
  temporal: singleStage1Input<"temporal">(),
  blur: singleStage1Input<"blur">(),
  border: singleStage1Input<"border">(),
  shadow: singleStage1Input<"shadow">(),
  dissolve: { inputs: node => [node.outgoing, node.incoming] },
  over: { inputs: node => node.inputs },
  "alpha-mix": { inputs: node => (node.input === undefined ? [node.effect, node.matte] : [node.input, node.effect, node.matte]) },
  shader: { inputs: node => Object.values(node.inputs), occurrence: node => node.sourceOccurrence },
  canvas: { inputs: node => Object.values(node.inputs), occurrence: node => node.sourceOccurrence },
  "space-3d": { inputs: node => Object.values(node.inputs) },
};

export function pictureInputs(node: PictureNode): readonly string[] {
  return STAGE1_PICTURE_NODE_DESCRIPTORS[node.kind].inputs(node as never);
}

export function pictureNodeOccurrence(node: PictureNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  const fn = STAGE1_PICTURE_NODE_DESCRIPTORS[node.kind].occurrence;
  return fn === undefined ? undefined : fn(node as never);
}

function assertNode(id: string, node: PictureNode, value: PictureGraph, program: CompilationGraph): void {
  assertIdentity(id, "Picture node id");
  switch (node.kind) {
    case "transparent": assertSpatialRegion(node.spatialDomain.region, `Picture ${id} domain`); return;
    case "path-mask": assertSpatialRegion(node.spatialDomain.region, `Picture path-mask ${id} domain`); return;
    case "composition": assert(node.child.picture !== undefined, `Picture ${id} requires a Composition Picture root.`); return;
    case "use": {
      const occurrence = value.occurrences[node.occurrence];
      assert(occurrence !== undefined, `Picture use ${id} requires a PictureOccurrence ${node.occurrence}.`);
      return;
    }
    case "restrict": assertRange(node.range, program.domain, `Picture restrict ${id}`); return;
    case "alpha-mix": node.ranges?.forEach(range => assertRange(range, program.domain, `Picture alpha mix ${id}`)); return;
    case "crop": assertSpatialRegion(node.region, `Picture crop ${id}`); return;
    case "remap": assertSpatialMap(node.mapping); return;

    case "over": assert(node.inputs.length > 0, `Picture over ${id} has no inputs.`); return;
    case "composite": case "rgb-transfer": case "color-space-convert": case "spatial": case "temporal":
    case "blur": case "border": case "shadow": case "dissolve": return;
    case "shader":
      assert(node.spatialDomain !== undefined || Object.keys(node.inputs).length > 0, `Picture shader ${id} has no inputs or spatial domain.`);
      if (node.sourceOccurrence !== undefined) {
        assert(value.occurrences[node.sourceOccurrence] !== undefined,
          `Picture shader ${id} requires a PictureOccurrence ${node.sourceOccurrence}.`);
      }
      return;
    case "canvas":
      assert(node.spatialDomain !== undefined || Object.keys(node.inputs).length > 0, `Picture canvas ${id} has no inputs or spatial domain.`);
      if (node.sourceOccurrence !== undefined) {
        assert(value.occurrences[node.sourceOccurrence] !== undefined,
          `Picture canvas ${id} requires a PictureOccurrence ${node.sourceOccurrence}.`);
      }
      return;
    case "space-3d":
      assertSpatialRegion(node.spatialDomain.region, `Picture space-3d ${id} domain`);
      return;
  }
}

function regionInside(region: SpatialRegion, domain: LocalSpatialDomain): boolean {
  const x = region.x - domain.region.x;
  const y = region.y - domain.region.y;
  return x >= 0 && y >= 0 && region.width <= domain.region.width - x && region.height <= domain.region.height - y;
}

function commonDomain(domains: readonly LocalSpatialDomain[], label: string): LocalSpatialDomain {
  const first = domains[0];
  assert(first !== undefined, `${label} has no Picture inputs.`);
  for (const domain of domains.slice(1)) {
    assert(sameSpatialDomain(first, domain), `${label} mixes spatial domains without a remap.`);
  }
  return first;
}

export function pictureNodeSpatialDomains(
  value: PictureGraph,
  program: CompilationGraph,
): ReadonlyMap<PictureNodeId, LocalSpatialDomain> {
  const domains = new Map<string, LocalSpatialDomain>();
  const domainOf = (id: string): LocalSpatialDomain => {
    const cached = domains.get(id);
    if (cached !== undefined) return cached;
    const node = value.nodes[id];
    assert(node !== undefined, `Programme ${program.id} Picture graph references missing node ${id}.`);
    let domain: LocalSpatialDomain;
    switch (node.kind) {
      case "transparent": domain = node.spatialDomain; break;
      case "path-mask": domain = node.spatialDomain; break;
      case "composition": domain = node.child.pictureDomain!; break;
      case "use": domain = value.occurrences[node.occurrence]!.picture.spatialDomain; break;
      case "restrict": case "composite": case "rgb-transfer": case "color-space-convert": case "spatial": case "temporal":
      case "blur": case "border": case "shadow": domain = domainOf(node.input); break;
      case "dissolve": domain = commonDomain([domainOf(node.outgoing), domainOf(node.incoming)], `Picture dissolve ${id}`); break;
      case "crop":
        domain = domainOf(node.input);
        if (!node.unclamped) {
          assert(regionInside(node.region, domain), `Picture crop ${id} lies outside spatial domain ${domain.id}.`);
        }
        break;
      case "remap":
        assert(sameSpatialDomain(domainOf(node.input), node.mapping.source), `Picture remap ${id} reads the wrong source domain.`);
        domain = node.mapping.target;
        break;
      case "over": domain = commonDomain(node.inputs.map(domainOf), `Picture over ${id}`); break;
      case "alpha-mix": domain = commonDomain(pictureInputs(node).map(domainOf), `Picture alpha mix ${id}`); break;
      case "shader": {
        const inputDomains = Object.values(node.inputs).map(domainOf);
        domain = node.spatialDomain !== undefined
          ? node.spatialDomain
          : commonDomain(inputDomains, `Picture shader ${id}`);
        break;
      }
      case "canvas": {
        const inputDomains = Object.values(node.inputs).map(domainOf);
        domain = node.spatialDomain !== undefined
          ? node.spatialDomain
          : commonDomain(inputDomains, `Picture canvas ${id}`);
        break;
      }
      case "space-3d":
        Object.values(node.inputs).forEach(domainOf);
        domain = node.spatialDomain;
        break;
    }
    domains.set(id, domain);
    return domain;
  };
  domainOf(value.root);
  return domains;
}

export function assertPictureGraph(value: PictureGraph, program: CompilationGraph): void {
  assertIdentity(value.root, "PictureGraph.root");
  assert(value.nodes[value.root] !== undefined, `Programme ${program.id} has no Picture root node ${value.root}.`);
  const entries = Object.entries(value.nodes);
  assert(entries.length > 0, `Programme ${program.id} has no Picture nodes.`);
  for (const [id, node] of entries) assertNode(id, node, value, program);
  const root = pictureNodeSpatialDomains(value, program).get(value.root)!;
  assert(sameSpatialDomain(root, program.pictureDomain!),
    `Programme ${program.id} Picture root closes in ${root.id}, not ${program.pictureDomain!.id}.`);
}

export function pictureGraphUses(value: PictureGraph): Set<string> {
  const uses = new Set<string>();
  for (const node of Object.values(value.nodes)) {
    const occ = pictureNodeOccurrence(node);
    if (occ !== undefined) uses.add(occ);
  }
  return uses;
}
