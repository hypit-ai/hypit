import type { NlePictureFrame, NlePictureTransform, NleProcessControlTime } from "@hypit/nle";
import type { NleStudioCatalogEntry, NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import { exactTemporalRational, type ExactTemporalValue, type TemporalRange, type TemporalRate } from "@hypit/temporal/algebra";
import {
  resolvePackText,
  type StudioShelfAssetCard,
  type StudioShelfComponentCard,
} from "./api.js";

export type StudioCatalogTab =
  | "audio"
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
  readonly activeRangeOverride?: TemporalRange;
  readonly assetsOverride?: Readonly<Record<string, string>>;
};

function durationFramesForRate(duration: ExactTemporalValue | undefined, editRate: TemporalRate, fallbackSeconds: number): number {
  const fps = editRate.numerator / editRate.denominator;
  if (duration === undefined) return Math.max(1, Math.round(fallbackSeconds * fps));
  const rational = exactTemporalRational(duration);
  const frames = Number(rational.numerator * BigInt(editRate.numerator)) / Number(rational.denominator * BigInt(editRate.denominator));
  return Number.isFinite(frames) && frames > 0 ? frames : Math.max(1, Math.round(fallbackSeconds * fps));
}

/** Deterministic `<project>/assets/packs/<packId>/<relPath>` destination written by `packs.adopt`. */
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

/** Map all `card.overrides.assets` entries strictly to `assets/packs/<card.packId>/<relPath>` and report adoption readiness. */
export function resolveCardAdoptedAssets(
  card: StudioShelfComponentCard,
  entries: readonly NleStudioMediaEntry[],
): { readonly allResolved: boolean; readonly resolved: Readonly<Record<string, string>> } {
  const declared = Object.entries(card.overrides?.assets ?? {});
  if (declared.length === 0) return { allResolved: true, resolved: {} };
  const resolved: Record<string, string> = {};
  let allResolved = true;
  for (const [slot, relPath] of declared) {
    const adoptedPath = packAssetAdoptedPath(card.packId, relPath);
    resolved[slot] = adoptedPath;
    if (!entries.some(entry => entry.state === "available" && entry.id === adoptedPath)) {
      allResolved = false;
    }
  }
  return { allResolved, resolved };
}

/**
 * Project a Shelf component/process/transition card directly into a timeline drag/click activation
 * using its static `card.runtime` metadata — zero runtime guessing and zero pre-adoption required.
 */
export function shelfCardToActivation(
  card: StudioShelfComponentCard,
  editRate: TemporalRate,
  locale?: string,
  adoptedEntry?: NleStudioCatalogEntry,
): StudioCatalogActivation {
  const title = resolvePackText(card.title, locale) || adoptedEntry?.title || card.offering;
  const overrides = card.overrides;
  const displayName = resolvePackText(overrides?.name, locale) || title;
  const declaredAssets = Object.entries(overrides?.assets ?? {});
  const assetsOverride = declaredAssets.length > 0
    ? Object.fromEntries(declaredAssets.map(([slot, rel]) => [slot, packAssetAdoptedPath(card.packId, rel)]))
    : undefined;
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
    ...(assetsOverride === undefined ? {} : { assetsOverride }),
  };

  switch (card.runtime.kind) {
    case "component":
      return {
        ...common,
        kind: "component",
        timeline: card.runtime.timeline,
        durationFrames: durationFramesForRate(overrides?.duration ?? card.runtime.defaultDuration, editRate, 5),
      };
    case "process": {
      const { medium, scopes, temporal, edgeTimed, defaultDuration } = card.runtime;
      const durationFrames = medium === "picture" && scopes.includes("adjust")
        ? durationFramesForRate(overrides?.duration ?? defaultDuration, editRate, 5)
        : undefined;
      const effectiveEdgeTimed = (overrides?.controlTime !== undefined && "edge" in overrides.controlTime)
        || (edgeTimed === true && overrides?.controlTime === undefined && overrides?.activeRange === undefined);
      return {
        ...common,
        kind: "process",
        medium,
        scopes,
        temporal: temporal || overrides?.controlTime !== undefined,
        ...(effectiveEdgeTimed ? { edgeTimed: true } : {}),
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
  card: StudioShelfComponentCard | undefined,
): boolean {
  if (activation !== undefined) {
    return activation.kind === "process"
      && activation.medium === "picture"
      && activation.scopes.includes("item")
      && !isEdgeTimedProcessBlockedForStack(activation);
  }
  if (card === undefined || card.runtime.kind !== "process") return false;
  const { medium, scopes, edgeTimed } = card.runtime;
  if (medium !== "picture" || !scopes.includes("item")) return false;
  const overrides = card.overrides;
  if (overrides?.activeRange !== undefined) return true;
  if (overrides?.controlTime !== undefined) return !("edge" in overrides.controlTime);
  return edgeTimed !== true;
}

export const stockAssetDragPrefix = "stock-asset:";

export const stockAssetDragId = (packId: string, cardId: string) =>
  `${stockAssetDragPrefix}${packId}:${cardId}`;

/**
 * Synthesize a draggable timeline entry for a locally installed (`ready: true`) Shelf audiovisual asset card (`video`/`image`/`audio`).
 */
export function stockAssetToDragEntry(
  card: StudioShelfAssetCard,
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
  }
}
