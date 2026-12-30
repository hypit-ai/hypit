import { isNleStudioPreviewTier, previewTierFor, type NleStudioPreviewPreference, type NleStudioPreviewTier } from "@hypit/nle/session/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { readApplicationHardware } from "./api.js";
import type { ProgrammePlaybackMode } from "./programme-playback.js";

export const defaultPanelWidths = { bin: 434, properties: 360 };
// The Media bin fits the source column, import, search and three display controls.
export const minimumPanelWidths = { bin: 346, properties: 180 };
export const maximumPanelWidths = { bin: 704, properties: 900 };
export type PanelSide = keyof typeof defaultPanelWidths;

const panelSizesKey = "hypit:nle:panel-sizes";
const timelineShareKey = "hypit:nle:timeline-share";
const autoTierKey = "hypit.nle.auto-preview-tier";

function readPanelWidths(): typeof defaultPanelWidths {
  try {
    const saved = JSON.parse(localStorage.getItem(panelSizesKey) ?? "null") as Partial<typeof defaultPanelWidths> | null;
    return Object.fromEntries(Object.entries(defaultPanelWidths).map(([side, fallback]) => {
      const panel = side as PanelSide;
      const value = saved?.[panel];
      return [panel, Number.isFinite(value)
        ? Math.max(minimumPanelWidths[panel], Math.min(maximumPanelWidths[panel], value!)) : fallback];
    })) as typeof defaultPanelWidths;
  } catch { return defaultPanelWidths; }
}

function readTimelineShare(): number {
  try {
    const share = Number(localStorage.getItem(timelineShareKey));
    if (share > 0 && share < 1) return share;
  } catch { /* Layout remains usable without storage. */ }
  return .44;
}

/** The quality automatic measurement last settled on in this browser. */
function rememberedAutoTier(): NleStudioPreviewTier | undefined {
  try {
    const value = localStorage.getItem(autoTierKey);
    return isNleStudioPreviewTier(value) ? value : undefined;
  } catch { return undefined; }
}

function startingTier(preference: NleStudioPreviewPreference): NleStudioPreviewTier {
  return (preference === "auto" ? rememberedAutoTier() : undefined) ?? previewTierFor(preference);
}

export type WorkspaceLayoutOptions = {
  readonly canvasPixels: number;
  readonly sessionTier: NleStudioPreviewTier | undefined;
  readonly previewQuality: NleStudioPreviewPreference;
  readonly onSetPreviewQuality?: (quality: NleStudioPreviewPreference) => void;
  readonly previewTransport: ProgrammePlaybackMode;
  readonly onSetPreviewTransport?: (mode: ProgrammePlaybackMode) => void;
  readonly onReportPreview: (tier: NleStudioPreviewTier) => void;
};

/**
 * Persisted NLE panel geometry, host-backed preview resolution tier/transport preferences,
 * software-GPU auto-tier capping, and expand state.
 */
export function useWorkspaceLayout({
  canvasPixels,
  sessionTier,
  previewQuality,
  onSetPreviewQuality,
  previewTransport,
  onSetPreviewTransport,
  onReportPreview,
}: WorkspaceLayoutOptions) {
  const [panelWidths, setPanelWidths] = useState(readPanelWidths);
  const [timelineShare, setTimelineShare] = useState(readTimelineShare);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [previewTier, setPreviewTierState] = useState<NleStudioPreviewTier>(() => startingTier(previewQuality));
  const [softwareGpu, setSoftwareGpu] = useState(false);

  const previewTierRef = useRef<NleStudioPreviewTier>(previewTier);
  const lastPreferenceRef = useRef<NleStudioPreviewPreference>(previewQuality);
  const syncedInitialTier = useRef(false);

  const adoptPreviewTier = useCallback((tier: NleStudioPreviewTier) => {
    if (previewTierRef.current === tier) return;
    previewTierRef.current = tier;
    setPreviewTierState(tier);
    onReportPreview(tier);
    try { localStorage.setItem(autoTierKey, tier); } catch { /* The current quality has already been applied. */ }
  }, [onReportPreview]);

  const changePreviewPreference = useCallback((preference: NleStudioPreviewPreference) => {
    lastPreferenceRef.current = preference;
    onSetPreviewQuality?.(preference);
    const tier = startingTier(preference);
    previewTierRef.current = tier;
    setPreviewTierState(tier);
    onReportPreview(tier);
  }, [onReportPreview, onSetPreviewQuality]);

  const changePreviewTransport = useCallback((mode: ProgrammePlaybackMode) => {
    onSetPreviewTransport?.(mode);
  }, [onSetPreviewTransport]);

  useEffect(() => {
    if (lastPreferenceRef.current === previewQuality) return;
    lastPreferenceRef.current = previewQuality;
    const tier = startingTier(previewQuality);
    if (previewTierRef.current === tier) return;
    previewTierRef.current = tier;
    setPreviewTierState(tier);
    onReportPreview(tier);
  }, [onReportPreview, previewQuality]);

  const handleHardwareGpu = useCallback((hw: boolean) => {
    if (!hw) setSoftwareGpu(true);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void readApplicationHardware(controller.signal).then(profile => {
      if (!controller.signal.aborted && profile?.hardwareGpu === false) setSoftwareGpu(true);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!softwareGpu || previewQuality !== "auto") return;
    const targetTier: NleStudioPreviewTier = canvasPixels >= 3840 * 2160 ? "quarter" : "half";
    if (previewTierRef.current === "full" || (targetTier === "quarter" && previewTierRef.current === "half")) {
      adoptPreviewTier(targetTier);
    }
  }, [adoptPreviewTier, canvasPixels, previewQuality, softwareGpu]);

  useEffect(() => {
    if (sessionTier === undefined) return;
    if (!syncedInitialTier.current) {
      syncedInitialTier.current = true;
      if ((previewQuality !== "auto" || rememberedAutoTier() !== undefined) && previewTierRef.current !== sessionTier) {
        onReportPreview(previewTierRef.current);
        return;
      }
    }
    if (sessionTier === previewTierRef.current) return;
    previewTierRef.current = sessionTier;
    setPreviewTierState(sessionTier);
  }, [previewQuality, onReportPreview, sessionTier]);

  const resizePanel = useCallback((side: PanelSide, width: number) => {
    setPanelWidths(current => {
      const next = { ...current, [side]: width };
      try { localStorage.setItem(panelSizesKey, JSON.stringify(next)); } catch { /* The current layout has already been applied. */ }
      return next;
    });
  }, []);

  const resizeTimeline = useCallback((share: number) => {
    setTimelineShare(share);
    try { localStorage.setItem(timelineShareKey, String(share)); } catch { /* The current layout has already been applied. */ }
  }, []);

  return {
    panelWidths,
    timelineShare,
    previewExpanded,
    setPreviewExpanded,
    previewPreference: previewQuality,
    previewTier,
    previewTransport,
    softwareGpu,
    handleHardwareGpu,
    adoptPreviewTier,
    changePreviewPreference,
    changePreviewTransport,
    resizePanel,
    resizeTimeline,
  };
}
