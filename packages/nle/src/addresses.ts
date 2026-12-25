import {
  forEachNlePictureInput,
  forEachNlePictureRigRef,
  forEachNlePointProjectionRef,
  forEachNleValRef,
} from "./references.js";
import {
  defaultNleAudioBusId,
  flattenNlePictureSpaces,
  flattenNlePictureTracks,
  isNlePictureSpace,
  isNlePictureStack,
  type NleComposition,
  type NlePictureLayer,
  type NleProject,
} from "./types.js";

/**
 * Semantic entity address inside one NLE Project document.
 *
 * Uses `/` as delimiter because legal NLE identities (`/^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u`)
 * allow colons (`:`) — e.g. default `<projectId>:composition` — and strictly forbid `/`.
 * Composition-scoped entities always include `compId` so multi-composition projects never
 * collide (e.g. `bus/<compA>/master` vs `bus/<compB>/master` and composition-local `<val>`).
 */
export type NleAddress =
  | "project"
  | `record/${string}`
  | `comp/${string}`
  | `layer/${string}/${string}`
  | `item/${string}`
  | `transition/${string}/${string}`
  | `crossfade/${string}/${string}`
  | `val/${string}/${string}`
  | `bus/${string}/${string}`
  | `group/${string}/${string}`;

export type ParsedNleAddress =
  | { readonly kind: "project" }
  | { readonly kind: "record"; readonly id: string }
  | { readonly kind: "comp"; readonly compId: string }
  | { readonly kind: "layer"; readonly compId: string; readonly id: string }
  | { readonly kind: "item"; readonly id: string }
  | { readonly kind: "transition"; readonly compId: string; readonly id: string }
  | { readonly kind: "crossfade"; readonly compId: string; readonly id: string }
  | { readonly kind: "val"; readonly compId: string; readonly id: string }
  | { readonly kind: "bus"; readonly compId: string; readonly id: string }
  | { readonly kind: "group"; readonly compId: string; readonly id: string };

export function parseNleAddress(address: NleAddress): ParsedNleAddress {
  if (address === "project") return { kind: "project" };
  const parts = address.split("/");
  const kind = parts[0];
  switch (kind) {
    case "record": return { kind, id: parts[1]! };
    case "comp": return { kind, compId: parts[1]! };
    case "item": return { kind, id: parts[1]! };
    case "layer":
    case "transition":
    case "crossfade":
    case "val":
    case "bus":
    case "group":
      return { kind, compId: parts[1]!, id: parts[2]! };
    default:
      throw new Error(`Invalid NLE address: ${address}`);
  }
}

function walkPictureLayerAddresses(
  values: Map<NleAddress, string>,
  compId: string,
  layers: readonly NlePictureLayer[],
  parentLayerId: string | null,
): void {
  for (const layer of layers) {
    if (isNlePictureStack(layer)) {
      values.set(`layer/${compId}/${layer.id}`, JSON.stringify({
        kind: "stack",
        parent: parentLayerId,
        id: layer.id,
        name: layer.name,
        enabled: layer.enabled,
        isolate: layer.isolate,
        transform: layer.transform,
        animations: layer.animations,
        ...(layer.isolate ? {
          clip: layer.clip,
          motionBlur: layer.motionBlur,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          processes: layer.processes,
          mask: layer.mask,
        } : {}),
        childIds: layer.tracks.map(child => child.id),
      }));
      walkPictureLayerAddresses(values, compId, layer.tracks, layer.id);
      continue;
    }
    if (isNlePictureSpace(layer)) {
      values.set(`layer/${compId}/${layer.id}`, JSON.stringify({
        kind: "space",
        parent: parentLayerId,
        id: layer.id,
        name: layer.name,
        enabled: layer.enabled,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        motionBlur: layer.motionBlur,
        animations: layer.animations,
        mask: layer.mask,
        cameraId: layer.camera?.id ?? null,
        childIds: layer.tracks.map(child => child.id),
      }));
      if (layer.camera !== undefined) {
        const cam = layer.camera;
        values.set(`layer/${compId}/${cam.id}`, JSON.stringify({
          kind: "camera",
          parent: layer.id,
          id: cam.id,
          name: cam.name,
          enabled: cam.enabled,
          itemLayout: cam.items.map(item => [item.id, item.start, item.duration]),
        }));
        for (const item of cam.items) {
          values.set(`item/${item.id}`, JSON.stringify({ compId, layerId: cam.id, item }));
        }
      }
      walkPictureLayerAddresses(values, compId, layer.tracks, layer.id);
      continue;
    }
    values.set(`layer/${compId}/${layer.id}`, JSON.stringify({
      kind: "picture",
      parent: parentLayerId,
      id: layer.id,
      name: layer.name,
      enabled: layer.enabled,
      itemLayout: layer.items.map(item => [item.id, item.start, item.duration]),
    }));
    for (const item of layer.items) {
      values.set(`item/${item.id}`, JSON.stringify({ compId, layerId: layer.id, item }));
    }
  }
}

/**
 * Compute canonical serialized values for every semantic address in an NLE Project.
 *
 * Crucially, track `layer/<compId>/<layerId>` hashes track metadata plus direct item
 * layout tuples `[id, start, duration]` — NOT item visual/audio properties — so concurrent
 * property edits to distinct clips on the same track touch disjoint `item/<id>` addresses
 * while any layout/membership change touches `layer/<compId>/<layerId>` and guards the
 * non-overlapping track invariant.
 */
export function nleAddressValues(project: NleProject): Map<NleAddress, string> {
  const values = new Map<NleAddress, string>();
  values.set("project", JSON.stringify({
    id: project.id,
    name: project.name,
    rootComposition: project.rootComposition,
    editRate: project.editRate,
    compositionIds: project.compositions.map(comp => comp.id),
  }));
  for (const record of project.parameterRecords ?? []) {
    values.set(`record/${record.id}`, JSON.stringify(record));
  }
  for (const comp of project.compositions) {
    values.set(`comp/${comp.id}`, JSON.stringify({
      name: comp.name,
      canvas: comp.picture.canvas,
      colorSpace: comp.picture.colorSpace ?? "srgb",
      displayTransform: comp.picture.displayTransform ?? "standard",
      pictureLayers: comp.picture.tracks.map(layer => layer.id),
      signals: (comp.picture.signals ?? []).map(signal => signal.id),
      rigs: (comp.picture.rigs ?? []).map(rig => rig.id),
      audioTracks: comp.audio.tracks.map(track => track.id),
      values: (comp.values ?? []).map(val => val.id),
      buses: comp.audio.buses.map(bus => bus.id),
      groups: comp.groups.map(group => group.id),
      transitions: comp.picture.transitions.map(transition => transition.id),
      crossfades: comp.audio.crossfades.map(crossfade => crossfade.id),
    }));
    walkPictureLayerAddresses(values, comp.id, comp.picture.tracks, null);
    for (const signal of comp.picture.signals ?? []) {
      values.set(`layer/${comp.id}/${signal.id}`, JSON.stringify({
        kind: "signal",
        parent: null,
        id: signal.id,
        name: signal.name,
        enabled: signal.enabled,
        itemLayout: signal.items.map(item => [item.id, item.start, item.duration]),
      }));
      for (const item of signal.items) {
        values.set(`item/${item.id}`, JSON.stringify({ compId: comp.id, layerId: signal.id, item }));
      }
    }
    for (const rig of comp.picture.rigs ?? []) {
      values.set(`layer/${comp.id}/${rig.id}`, JSON.stringify({
        kind: "rig",
        parent: null,
        id: rig.id,
        name: rig.name,
        enabled: rig.enabled,
        itemLayout: rig.items.map(item => [item.id, item.start, item.duration]),
      }));
      for (const item of rig.items) {
        values.set(`item/${item.id}`, JSON.stringify({ compId: comp.id, layerId: rig.id, item }));
      }
    }
    for (const track of comp.audio.tracks) {
      values.set(`layer/${comp.id}/${track.id}`, JSON.stringify({
        kind: "audio",
        parent: null,
        id: track.id,
        name: track.name,
        enabled: track.enabled,
        audioBus: track.audioBus,
        gain: track.gain,
        pan: track.pan,
        animations: track.animations,
        sends: track.sends,
        processes: track.processes,
        itemLayout: track.items.map(item => [item.id, item.start, item.duration]),
      }));
      for (const item of track.items) {
        values.set(`item/${item.id}`, JSON.stringify({ compId: comp.id, layerId: track.id, item }));
      }
    }
    for (const val of comp.values ?? []) {
      values.set(`val/${comp.id}/${val.id}`, JSON.stringify(val));
    }
    for (const bus of comp.audio.buses) {
      values.set(`bus/${comp.id}/${bus.id}`, JSON.stringify(bus));
    }
    for (const group of comp.groups) {
      values.set(`group/${comp.id}/${group.id}`, JSON.stringify(group));
    }
    for (const transition of comp.picture.transitions) {
      values.set(`transition/${comp.id}/${transition.id}`, JSON.stringify(transition));
    }
    for (const crossfade of comp.audio.crossfades) {
      values.set(`crossfade/${comp.id}/${crossfade.id}`, JSON.stringify(crossfade));
    }
  }
  return values;
}

/** Semantic addresses whose value, existence, or container layout differs between two snapshots. */
export function changedNleAddresses(before: NleProject, after: NleProject): Set<NleAddress> {
  const first = nleAddressValues(before);
  const second = nleAddressValues(after);
  const changed = new Set<NleAddress>();
  for (const [address, value] of first) {
    if (second.get(address) !== value) changed.add(address);
  }
  for (const address of second.keys()) {
    if (!first.has(address)) changed.add(address);
  }
  return changed;
}

function addParameterRefReads(reads: Set<NleAddress>, refs: readonly string[] | undefined): void {
  for (const id of refs ?? []) reads.add(`record/${id}`);
}

function ownerAddressForAnimatedHost(
  comp: NleComposition,
  entry: Parameters<Parameters<typeof forEachNleValRef>[1]>[0]
    | Parameters<Parameters<typeof forEachNlePointProjectionRef>[1]>[0],
): NleAddress {
  switch (entry.kind) {
    case "picture-item":
    case "camera":
    case "rig":
    case "audio-item":
      return `item/${entry.item.id}`;
    case "stack":
      return `layer/${comp.id}/${entry.stack.id}`;
    case "space":
      return `layer/${comp.id}/${entry.space.id}`;
    case "transition":
      return `transition/${comp.id}/${entry.transition.id}`;
    case "audio-track":
      return `layer/${comp.id}/${entry.audioTrack.id}`;
    case "audio-bus":
      return `bus/${comp.id}/${entry.bus.id}`;
  }
}

/**
 * Upstream entity addresses that any written address depends on in `project`.
 * Ensures concurrent mutations cannot delete or break a referenced `<val>`, `<rig>`, `<signal>`,
 * `<bus>`, `<parameter-record>`, nested `<composition>`, or transition/group member.
 */
export function nleReadsOf(project: NleProject, writes: ReadonlySet<NleAddress>): Set<NleAddress> {
  const reads = new Set<NleAddress>();
  if (writes.size === 0) return reads;
  if (writes.has("project")) {
    reads.add(`comp/${project.rootComposition}`);
  }

  for (const comp of project.compositions) {
    const compId = comp.id;

    // 1. Item-level parameterRefs and nested composition references
    for (const track of flattenNlePictureTracks(comp.picture.tracks)) {
      for (const item of track.items) {
        if (!writes.has(`item/${item.id}`)) continue;
        if (item.kind === "adjust") {
          for (const proc of item.processes) addParameterRefReads(reads, proc.parameterRefs);
        } else {
          if (item.source === "composition") reads.add(`comp/${item.composition}`);
          if (item.source === "component") addParameterRefReads(reads, item.parameterRefs);
          for (const proc of item.picture.processes ?? []) addParameterRefReads(reads, proc.parameterRefs);
        }
      }
    }
    for (const signal of comp.picture.signals ?? []) {
      for (const item of signal.items) {
        if (!writes.has(`item/${item.id}`)) continue;
        if (item.source === "composition") reads.add(`comp/${item.composition}`);
        if (item.source === "component") addParameterRefReads(reads, item.parameterRefs);
        for (const proc of item.picture.processes ?? []) addParameterRefReads(reads, proc.parameterRefs);
      }
    }
    for (const track of comp.audio.tracks) {
      if (writes.has(`layer/${compId}/${track.id}`)) {
        if (track.audioBus !== undefined && track.audioBus !== defaultNleAudioBusId) {
          reads.add(`bus/${compId}/${track.audioBus}`);
        }
        for (const send of track.sends ?? []) {
          reads.add(`bus/${compId}/${send.to}`);
        }
        for (const proc of track.processes ?? []) addParameterRefReads(reads, proc.parameterRefs);
      }
      for (const item of track.items) {
        if (!writes.has(`item/${item.id}`)) continue;
        if (item.source === "composition") reads.add(`comp/${item.composition}`);
        for (const proc of item.processes ?? []) addParameterRefReads(reads, proc.parameterRefs);
      }
    }

    // 2. Stack processes parameterRefs
    const walkStacks = (layers: readonly NlePictureLayer[]) => {
      for (const layer of layers) {
        if (isNlePictureStack(layer)) {
          if (layer.isolate && writes.has(`layer/${compId}/${layer.id}`)) {
            for (const proc of layer.processes ?? []) addParameterRefReads(reads, proc.parameterRefs);
          }
          walkStacks(layer.tracks);
        }
      }
    };
    walkStacks(comp.picture.tracks);

    // 3. Transitions, Crossfades, Groups, Buses
    for (const tr of comp.picture.transitions) {
      const trAddr: NleAddress = `transition/${compId}/${tr.id}`;
      if (writes.has(trAddr)) {
        reads.add(`item/${tr.outgoing}`);
        reads.add(`item/${tr.incoming}`);
        addParameterRefReads(reads, tr.parameterRefs);
      }
    }
    for (const cf of comp.audio.crossfades) {
      const cfAddr: NleAddress = `crossfade/${compId}/${cf.id}`;
      if (writes.has(cfAddr)) {
        reads.add(`item/${cf.outgoing}`);
        reads.add(`item/${cf.incoming}`);
      }
    }
    for (const group of comp.groups) {
      if (writes.has(`group/${compId}/${group.id}`)) {
        for (const memberId of group.items) reads.add(`item/${memberId}`);
      }
    }
    for (const bus of comp.audio.buses) {
      if (!writes.has(`bus/${compId}/${bus.id}`)) continue;
      if (bus.output !== undefined && bus.output !== defaultNleAudioBusId) {
        reads.add(`bus/${compId}/${bus.output}`);
      }
      for (const send of bus.sends ?? []) reads.add(`bus/${compId}/${send.to}`);
      for (const proc of bus.processes ?? []) {
        addParameterRefReads(reads, proc.parameterRefs);
        for (const srcBus of Object.values(proc.busInputs ?? {})) {
          reads.add(`bus/${compId}/${srcBus}`);
        }
      }
    }

    // 4. Authoritative reference traversals from references.ts
    forEachNlePictureInput(comp, (entry) => {
      const ownerAddr: NleAddress = entry.kind === "component" || entry.kind === "process" || entry.kind === "adjust"
        ? `item/${entry.item.id}`
        : entry.kind === "stack"
          ? `layer/${compId}/${entry.stack.id}`
          : entry.kind === "space"
            ? `layer/${compId}/${entry.space.id}`
            : `transition/${compId}/${entry.transition.id}`;
      if (!writes.has(ownerAddr)) return;
      if (entry.input.source === "signal") reads.add(`layer/${compId}/${entry.input.signal}`);
      else if (entry.input.source === "composition") reads.add(`comp/${entry.input.composition}`);
    });

    forEachNlePictureRigRef(comp, (entry) => {
      const ownerAddr: NleAddress = entry.kind === "stack"
        ? `layer/${compId}/${entry.stack.id}`
        : `item/${entry.item.id}`;
      if (writes.has(ownerAddr)) reads.add(`layer/${compId}/${entry.rig}`);
    });

    forEachNleValRef(comp, (entry) => {
      if (writes.has(ownerAddressForAnimatedHost(comp, entry))) {
        reads.add(`val/${compId}/${entry.ref}`);
      }
    });

    forEachNlePointProjectionRef(comp, (entry) => {
      if (!writes.has(ownerAddressForAnimatedHost(comp, entry))) return;
      reads.add(`layer/${compId}/${entry.projectSpace}`);
      if (entry.projectTarget !== undefined) reads.add(`item/${entry.projectTarget}`);
      if (entry.projectRig !== undefined) reads.add(`layer/${compId}/${entry.projectRig}`);
    });

    // Camera track resides inside its owning space
    for (const space of flattenNlePictureSpaces(comp.picture.tracks)) {
      if (space.camera !== undefined && writes.has(`layer/${compId}/${space.camera.id}`)) {
        reads.add(`layer/${compId}/${space.id}`);
      }
    }
  }

  return reads;
}

/** Return true when `changed` ("all" or an address set) intersects `watched`. */
export function nleAddressesOverlap(
  changed: ReadonlySet<NleAddress> | "all",
  watched: ReadonlySet<NleAddress>,
): boolean {
  if (watched.size === 0) return false;
  if (changed === "all") return true;
  for (const address of watched) {
    if (changed.has(address)) return true;
  }
  return false;
}
