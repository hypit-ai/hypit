import type { NleAdjustTrackRole, NleComponentTrackRole, NlePictureLayout, NleProcessControlTime, NleProcessScope } from "@hypit/nle";
import type { NleStudioCatalogEntry, NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import { exactTemporalRational, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import {
  resolveLibraryText,
  type StudioGlobalLibraryAssetCard,
  type StudioGlobalLibraryPackageCard,
} from "./api.js";

export type StudioCatalogTab =
  | "text"
  | "subtitle"
  | "sticker"
  | "shape"
  | "component"
  | "filter"
  | "effect"
  | "style"
  | "animation"
  | "transition";

export function defaultCatalogTab(entry: NleStudioCatalogEntry): StudioCatalogTab | "audio" {
  switch (entry.kind) {
    case "component":
    case "adjust":
      return entry.role;
    case "process":
      if (entry.medium === "audio") return "audio";
      return entry.temporal ? "animation" : "style";
    case "transition":
      return "transition";
  }
}

export type StudioCatalogActivation = NleStudioCatalogEntry & {
  readonly cardId?: string;
  readonly displayName?: string;
  readonly parametersOverride?: Readonly<Record<string, unknown>>;
  readonly durationOverride?: ExactTemporalValue;
  readonly layoutOverride?: NlePictureLayout;
  readonly controlTimeOverride?: NleProcessControlTime;
  readonly activeRangeOverride?: import("@hypit/temporal/algebra").TemporalRange;
  readonly assetsOverride?: Readonly<Record<string, string>>;
};

export function cardToActivation(
  entry: NleStudioCatalogEntry,
  card: StudioGlobalLibraryPackageCard,
  locale?: string,
  resolvedAssetsOverride?: Readonly<Record<string, string>>,
): StudioCatalogActivation {
  const title = resolveLibraryText(card.title, locale) || entry.title;
  const overrides = card.overrides;
  const displayName = resolveLibraryText(overrides?.name, locale) || title;
  const effectiveAssets = resolvedAssetsOverride !== undefined && Object.keys(resolvedAssetsOverride).length > 0
    ? resolvedAssetsOverride
    : overrides?.assets;
  return {
    ...entry,
    title,
    cardId: card.id,
    displayName,
    ...(overrides?.parameters === undefined ? {} : { parametersOverride: overrides.parameters }),
    ...(overrides?.duration === undefined ? {} : { durationOverride: overrides.duration }),
    ...(overrides?.layout === undefined ? {} : { layoutOverride: overrides.layout }),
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

const componentRoles = new Set<NleComponentTrackRole>(["text", "subtitle", "sticker", "shape", "component"]);
const adjustRoles = new Set<NleAdjustTrackRole>(["filter", "effect"]);

/**
 * Synthesize an accurate drag descriptor for a `resident: true` Global Library package card that has not
 * yet been adopted into `<project>/components/library/`, so users can drag resident cards straight onto the timeline.
 */
export function residentCardToDragActivation(
  card: StudioGlobalLibraryPackageCard,
  editRate: TemporalRate,
  locale?: string,
): StudioCatalogActivation {
  const title = resolveLibraryText(card.title, locale) || card.offering;
  const overrides = card.overrides;
  const displayName = resolveLibraryText(overrides?.name, locale) || title;
  const common = {
    package: card.package,
    offering: card.offering,
    title,
    cardId: card.id,
    displayName,
    ...(overrides?.parameters === undefined ? {} : { parametersOverride: overrides.parameters }),
    ...(overrides?.duration === undefined ? {} : { durationOverride: overrides.duration }),
    ...(overrides?.layout === undefined ? {} : { layoutOverride: overrides.layout }),
    ...(overrides?.controlTime === undefined ? {} : { controlTimeOverride: overrides.controlTime }),
    ...(overrides?.activeRange === undefined ? {} : { activeRangeOverride: overrides.activeRange }),
    ...(overrides?.assets === undefined ? {} : { assetsOverride: overrides.assets }),
  };
  switch (card.kind) {
    case "component": {
      const role: NleComponentTrackRole = componentRoles.has(card.category as NleComponentTrackRole)
        ? (card.category as NleComponentTrackRole)
        : "component";
      return {
        ...common,
        kind: "component",
        role,
        durationFrames: durationFramesForRate(overrides?.duration, editRate, 5),
      };
    }
    case "adjust": {
      const role: NleAdjustTrackRole = adjustRoles.has(card.category as NleAdjustTrackRole)
        ? (card.category as NleAdjustTrackRole)
        : "effect";
      return {
        ...common,
        kind: "adjust",
        role,
        ...(card.onItem === undefined ? {} : { onItem: card.onItem }),
        durationFrames: durationFramesForRate(overrides?.duration, editRate, 5),
      };
    }
    case "process": {
      const medium = card.medium ?? (card.category === "audio-effect" ? "audio" : "picture");
      const scopes: readonly NleProcessScope[] = card.scopes
        ?? (medium === "audio" ? ["item", "track", "bus"] : ["item"]);
      return {
        ...common,
        kind: "process",
        medium,
        scopes,
        temporal: card.category === "animation" || overrides?.controlTime !== undefined,
      };
    }
    case "transition":
      return {
        ...common,
        kind: "transition",
      };
  }
}

export const catalogDragId = ({ kind, package: packageName, offering, cardId }: StudioCatalogActivation) =>
  cardId !== undefined
    ? `catalog:${kind}:${packageName}:${offering}:${cardId}`
    : `catalog:${kind}:${packageName}:${offering}`;

export const stockAssetDragPrefix = "stock-asset:";

export const stockAssetDragId = (cardId: string) => `${stockAssetDragPrefix}${cardId}`;

/**
 * Synthesize a draggable timeline entry for a `resident: true` stock asset card (`video`/`image`/`audio`/`lut`).
 * Non-timeline production assets (`font`/`lottie`/`model-3d`/`data`) return `undefined`.
 */
export function stockAssetToDragEntry(
  card: StudioGlobalLibraryAssetCard,
  fallbackName: string,
  editRate: TemporalRate,
  locale?: string,
): NleStudioMediaEntry | undefined {
  if (!card.resident) return undefined;
  const title = resolveLibraryText(card.title, locale) || fallbackName;
  const fps = editRate.numerator / editRate.denominator;
  const durationFrames = card.durationSeconds !== undefined && Number.isFinite(card.durationSeconds) && card.durationSeconds > 0
    ? Math.max(1, Math.round(card.durationSeconds * fps))
    : undefined;
  switch (card.assetKind) {
    case "audio":
      return {
        id: stockAssetDragId(card.id),
        name: title,
        kind: "audio",
        state: "available",
        ...(durationFrames === undefined ? {} : { durationFrames }),
      };
    case "image":
      return {
        id: stockAssetDragId(card.id),
        name: title,
        kind: "picture",
        pictureKind: "constant",
        state: "available",
      };
    case "video":
      return {
        id: stockAssetDragId(card.id),
        name: title,
        kind: "audiovisual",
        pictureKind: "signal",
        state: "available",
        ...(durationFrames === undefined ? {} : { durationFrames }),
      };
    case "lut":
      return {
        id: stockAssetDragId(card.id),
        name: title,
        kind: "lut",
        state: "available",
      };
    default:
      return undefined;
  }
}
