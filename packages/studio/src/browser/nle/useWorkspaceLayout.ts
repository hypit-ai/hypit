import { previewTierFor, type NleStudioPreviewPreference, type NleStudioPreviewTier } from "@hypit/nle/session/shared";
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
const previewTransportKey = "hypit:nle:preview-transport";
const previewTierKey = "hypit:nle:preview-tier";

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

function readPreviewTransport(): ProgrammePlaybackMode {
  try {
    return localStorage.getItem(previewTransportKey) === "render-locked" ? "render-locked" : "realtime";
  } catch { /* Preference can remain session-local. */ }
  return "realtime";
}

function readPreviewPreference(): NleStudioPreviewPreference {
  try {
    const saved = localStorage.getItem(previewTierKey);
    if (saved === "auto") return "auto";
    if (saved === "full" || saved === "half" || saved === "quarter") return saved;
  } catch { /* Preference can remain session-local. */ }
  return "auto";
}

export type WorkspaceLayoutOptions = {
  readonly canvasPixels: number;
  readonly sessionTier: NleStudioPreviewTier | undefined;
  readonly onReportPreview: (tier: NleStudioPreviewTier) => void;
};

/**
 * Persisted NLE panel geometry, preview resolution tier/transport preferences,
 * software-GPU auto-tier capping, and expand state.
 */
export function useWorkspaceLayout({
  canvasPixels,
  sessionTier,
  onReportPreview,
}: WorkspaceLayoutOptions) {
  const [panelWidths, setPanelWidths] = useState(readPanelWidths);
  const [timelineShare, setTimelineShare] = useState(readTimelineShare);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [previewPreference, setPreviewPreferenceState] = useState<NleStudioPreviewPreference>(readPreviewPreference);
  const [previewTier, setPreviewTierState] = useState<NleStudioPreviewTier>(() => previewTierFor(readPreviewPreference()));
  const [previewTransport, setPreviewTransportState] = useState<ProgrammePlaybackMode>(readPreviewTransport);
  const [softwareGpu, setSoftwareGpu] = useState(false);

  const previewTierRef = useRef<NleStudioPreviewTier>(previewTier);
  const syncedInitialTier = useRef(false);

  const adoptPreviewTier = useCallback((tier: NleStudioPreviewTier) => {
    if (previewTierRef.current === tier) return;
    previewTierRef.current = tier;
    setPreviewTierState(tier);
    onReportPreview(tier);
  }, [onReportPreview]);

  const changePreviewPreference = useCallback((preference: NleStudioPreviewPreference) => {
    setPreviewPreferenceState(preference);
    try { localStorage.setItem(previewTierKey, preference); } catch { /* Preference can remain session-local. */ }
    const tier = previewTierFor(preference);
    previewTierRef.current = tier;
    setPreviewTierState(tier);
    onReportPreview(tier);
  }, [onReportPreview]);

  const changePreviewTransport = useCallback((mode: ProgrammePlaybackMode) => {
    setPreviewTransportState(mode);
    try { localStorage.setItem(previewTransportKey, mode); } catch { /* Preference can remain session-local. */ }
  }, []);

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
    if (!softwareGpu || previewPreference !== "auto") return;
    const targetTier: NleStudioPreviewTier = canvasPixels >= 3840 * 2160 ? "quarter" : "half";
    if (previewTierRef.current === "full" || (targetTier === "quarter" && previewTierRef.current === "half")) {
      adoptPreviewTier(targetTier);
    }
  }, [adoptPreviewTier, canvasPixels, previewPreference, softwareGpu]);

  useEffect(() => {
    if (sessionTier === undefined) return;
    if (!syncedInitialTier.current) {
      syncedInitialTier.current = true;
      if (previewPreference !== "auto" && previewTierRef.current !== sessionTier) {
        onReportPreview(previewTierRef.current);
        return;
      }
    }
    if (sessionTier === previewTierRef.current) return;
    previewTierRef.current = sessionTier;
    setPreviewTierState(sessionTier);
  }, [previewPreference, onReportPreview, sessionTier]);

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
    previewPreference,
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
