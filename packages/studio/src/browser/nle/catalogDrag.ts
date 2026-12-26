import type { NleComponentTimelineAppearance, NlePictureFrame, NlePictureTransform, NleProcessControlTime, NleProcessScope } from "@hypit/nle";
import type { NleStudioCatalogEntry, NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import { exactTemporalRational, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import {
  resolvePackText,
  type StudioPackAssetCard,
  type StudioPackComponentCard,
} from "./api.js";

export type StudioCatalogTab =
  | "component"
  | "text"
  | "effect"
  | "transition";

export type StudioCatalogActivation = NleStudioCatalogEntry & {
  readonly packId?: string;
  readonly cardId?: string;
  readonly displayName?: string;
  readonly parametersOverride?: Readonly<Record<string, unknown>>;
  readonly durationOverride?: ExactTemporalValue;
  readonly frameOverride?: NlePictureFrame;
  readonly transformOverride?: NlePictureTransform;
  readonly controlTimeOverride?: NleProcessControlTime;
  readonly activeRangeOverride?: import("@hypit/temporal/algebra").TemporalRange;
  readonly assetsOverride?: Readonly<Record<string, string>>;
};

export function cardToActivation(
  entry: NleStudioCatalogEntry,
  card: StudioPackComponentCard,
  locale?: string,
  resolvedAssetsOverride?: Readonly<Record<string, string>>,
): StudioCatalogActivation {
  const title = resolvePackText(card.title, locale) || entry.title;
  const overrides = card.overrides;
  const displayName = resolvePackText(overrides?.name, locale) || title;
  const effectiveAssets = resolvedAssetsOverride !== undefined && Object.keys(resolvedAssetsOverride).length > 0
    ? resolvedAssetsOverride
    : overrides?.assets;
  return {
    ...entry,
    title,
    packId: card.packId,
    cardId: card.id,
    displayName,
    ...(overrides?.parameters === undefined ? {} : { parametersOverride: overrides.parameters }),
    ...(overrides?.duration === undefined ? {} : { durationOverride: overrides.duration }),
    ...(overrides?.frame === undefined ? {} : { frameOverride: overrides.frame }),
    ...(overrides?.transform === undefined ? {} : { transformOverride: overrides.transform }),
    ...(overrides?.controlTime === undefined ? {} : { controlTimeOverride: overrides.controlTime }),
    ...(overrides?.activeRange === undefined ? {} : { activeRangeOverride: overrides.activeRange }),
    ...(effectiveAssets === undefined ? {} : { assetsOverride: effectiveAssets }),
  };
}

function durationFramesForRate(duration: ExactTemporalValue | undefined, editRate: TemporalRate, fallbackSeconds: number): number {
  const fps = editRate.numerator / editRate.denominator;
  if (duration === undefined) return Math.max(1, Math.round(fallbackSeconds * fps));
  const rational = exactTemporalRational(duration);
  const frames = Number(rational.numerator * BigInt(editRate.numerator)) / Number(rational.denominator * BigInt(editRate.denominator));
  return Number.isFinite(frames) && frames > 0 ? frames : Math.max(1, Math.round(fallbackSeconds * fps));
}

/**
 * Synthesize an accurate drag descriptor for a locally installed (`ready: true`) Pack card that has not
 * yet been adopted into `<project>/components/packs/<packId>/<slug>`, so users can drag ready cards straight onto the timeline.
 */
export function readyCardToDragActivation(
  card: StudioPackComponentCard,
  editRate: TemporalRate,
  locale?: string,
): StudioCatalogActivation {
  const title = resolvePackText(card.title, locale) || card.offering;
  const overrides = card.overrides;
  const displayName = resolvePackText(overrides?.name, locale) || title;
  const common = {
    package: card.package,
    offering: card.offering,
    title,
    packId: card.packId,
    cardId: card.id,
    displayName,
    ...(overrides?.parameters === undefined ? {} : { parametersOverride: overrides.parameters }),
    ...(overrides?.duration === undefined ? {} : { durationOverride: overrides.duration }),
    ...(overrides?.frame === undefined ? {} : { frameOverride: overrides.frame }),
    ...(overrides?.transform === undefined ? {} : { transformOverride: overrides.transform }),
    ...(overrides?.controlTime === undefined ? {} : { controlTimeOverride: overrides.controlTime }),
    ...(overrides?.activeRange === undefined ? {} : { activeRangeOverride: overrides.activeRange }),
    ...(overrides?.assets === undefined ? {} : { assetsOverride: overrides.assets }),
  };
  switch (card.kind) {
    case "component": {
      const timeline: NleComponentTimelineAppearance = card.timeline
        ?? (card.category === "text" ? "text" : "card");
      return {
        ...common,
        kind: "component",
        timeline,
        durationFrames: durationFramesForRate(overrides?.duration, editRate, 5),
      };
    }
    case "process": {
      const medium = card.medium ?? "picture";
      const scopes: readonly NleProcessScope[] = card.scopes
        ?? (medium === "audio" ? ["item", "track", "bus"] : ["item"]);
      const durationFrames = medium === "picture" && scopes.includes("adjust")
        ? durationFramesForRate(overrides?.duration, editRate, 5)
        : undefined;
      const edgeTimed = (overrides?.controlTime !== undefined && "edge" in overrides.controlTime)
        || (card.edgeTimed === true && overrides?.controlTime === undefined && overrides?.activeRange === undefined);
      return {
        ...common,
        kind: "process",
        medium,
        scopes,
        temporal: card.edgeTimed === true || overrides?.controlTime !== undefined,
        ...(edgeTimed ? { edgeTimed: true } : {}),
        ...(durationFrames === undefined ? {} : { durationFrames }),
      };
    }
    case "transition":
      return {
        ...common,
        kind: "transition",
      };
  }
}

export const catalogDragId = ({ kind, package: packageName, offering, packId, cardId }: StudioCatalogActivation) =>
  packId !== undefined && cardId !== undefined
    ? `catalog:${kind}:${packageName}:${offering}:${packId}:${cardId}`
    : cardId !== undefined
      ? `catalog:${kind}:${packageName}:${offering}:${cardId}`
      : `catalog:${kind}:${packageName}:${offering}`;

/**
 * Single frontend truth matching backend `process.materialize` (`target.kind === "stack"`):
 * edge-anchored animations cannot target an isolated `<stack>` without an explicit `activeRange`.
 */
export function isEdgeTimedProcessBlockedForStack(
  entry: Extract<StudioCatalogActivation, { readonly kind: "process" }>,
): boolean {
  if (entry.activeRangeOverride !== undefined) return false;
  if (entry.controlTimeOverride !== undefined) return "edge" in entry.controlTimeOverride;
  return entry.edgeTimed === true;
}

export function canApplyCatalogProcessToStack(
  activation: StudioCatalogActivation | undefined,
  card: StudioPackComponentCard | undefined,
): boolean {
  if (activation !== undefined) {
    return activation.kind === "process"
      && activation.medium === "picture"
      && activation.scopes.includes("item")
      && !isEdgeTimedProcessBlockedForStack(activation);
  }
  if (card === undefined || card.kind !== "process") return false;
  const medium = card.medium ?? "picture";
  const scopes = card.scopes ?? (medium === "audio" ? (["item", "track", "bus"] as const) : (["item"] as const));
  if (medium !== "picture" || !scopes.includes("item")) return false;
  const overrides = card.overrides;
  if (overrides?.activeRange !== undefined) return true;
  if (overrides?.controlTime !== undefined) return !("edge" in overrides.controlTime);
  return card.edgeTimed !== true;
}

export const stockAssetDragPrefix = "stock-asset:";

export const stockAssetDragId = (packId: string, cardId: string) =>
  `${stockAssetDragPrefix}${packId}:${cardId}`;

/** Deterministic `<project>/assets/packs/<packId>/<relPath>` path matching `ProjectAssetService.adoptPackAsset`. */
export function packAssetAdoptedPath(packId: string, relPath: string): string {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\/+/u, "");
  return `assets/packs/${packId}/${normalized}`;
}

export function findAdoptedPackAsset(
  entries: readonly NleStudioMediaEntry[],
  packId: string,
  relPath: string,
): NleStudioMediaEntry | undefined {
  const expected = packAssetAdoptedPath(packId, relPath);
  return entries.find(entry => entry.state === "available" && entry.id === expected);
}

export function resolveCardAdoptedAssets(
  card: StudioPackComponentCard,
  entries: readonly NleStudioMediaEntry[],
): { readonly allResolved: boolean; readonly resolved: Readonly<Record<string, string>> } {
  const declared = Object.entries(card.overrides?.assets ?? {});
  if (declared.length === 0) return { allResolved: true, resolved: {} };
  const resolved: Record<string, string> = {};
  let allResolved = true;
  for (const [slot, ref] of declared) {
    if (ref.startsWith("assets/")) {
      resolved[slot] = ref;
    } else {
      const adopted = findAdoptedPackAsset(entries, card.packId, ref);
      if (adopted !== undefined) resolved[slot] = adopted.id;
      else allResolved = false;
    }
  }
  return { allResolved, resolved };
}

/**
 * Synthesize a draggable timeline entry for a locally installed (`ready: true`) Pack asset card (`video`/`image`/`audio`/`lut`).
 * Non-timeline production assets (`font`/`lottie`/`model-3d`/`data`) return `undefined`.
 */
export function stockAssetToDragEntry(
  card: StudioPackAssetCard,
  fallbackName: string,
  editRate: TemporalRate,
  locale?: string,
): NleStudioMediaEntry | undefined {
  if (!card.ready) return undefined;
  const title = resolvePackText(card.title, locale) || fallbackName;
  const fps = editRate.numerator / editRate.denominator;
  const durationFrames = card.durationSeconds !== undefined && Number.isFinite(card.durationSeconds) && card.durationSeconds > 0
    ? Math.max(1, Math.round(card.durationSeconds * fps))
    : undefined;
  switch (card.assetKind) {
    case "audio":
      return {
        id: stockAssetDragId(card.packId, card.id),
        name: title,
        kind: "audio",
        state: "available",
        ...(durationFrames === undefined ? {} : { durationFrames }),
      };
    case "image":
      return {
        id: stockAssetDragId(card.packId, card.id),
        name: title,
        kind: "picture",
        pictureKind: "constant",
        state: "available",
      };
    case "video":
      return {
        id: stockAssetDragId(card.packId, card.id),
        name: title,
        kind: "audiovisual",
        pictureKind: "signal",
        state: "available",
        ...(durationFrames === undefined ? {} : { durationFrames }),
      };
    case "lut":
      return {
        id: stockAssetDragId(card.packId, card.id),
        name: title,
        kind: "lut",
        state: "available",
      };
    default:
      return undefined;
  }
}
