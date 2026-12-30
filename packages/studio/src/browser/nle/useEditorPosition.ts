import { assertExactTemporalValue, exactTemporalZero, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { clampStudioTime, studioFramePosition, studioPositionTime } from "@hypit/nle/session/shared";
import { useEffect, useLayoutEffect, useRef } from "react";
import type { NleStudioOpenProjection } from "@hypit/nle/session/protocol";
import { editableSelection } from "./selection.js";

type Position = { readonly at: ExactTemporalValue; readonly selection: readonly string[] };
type EditorPosition = { previewExpanded: boolean; positions: Record<string, Position> };

function read(key: string): EditorPosition {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null") as EditorPosition | null;
    return { previewExpanded: value?.previewExpanded === true,
      positions: value?.positions && typeof value.positions === "object" && !Array.isArray(value.positions) ? value.positions : {} };
  } catch { return { previewExpanded: false, positions: {} }; }
}

export function useEditorPosition(session: NleStudioOpenProjection | undefined, value: Position & { readonly previewExpanded: boolean }, navigationFrame: { current: number | undefined }, restore: (position: Position & { readonly previewExpanded: boolean }) => void) {
  const key = session === undefined ? undefined : `hypit:nle:position:${session.project.name}/${session.project.document}`;
  const composition = session?.timeline.scene.composition;
  const active = useRef<{ key: string; composition: string; saved: EditorPosition } | undefined>(undefined);
  const restoring = useRef(false);
  const restoreRef = useRef(restore); restoreRef.current = restore;

  useLayoutEffect(() => {
    if (!key || !composition || !session) return;
    const initial = active.current?.key !== key;
    const saved = initial ? read(key) : active.current!.saved;
    active.current = { key, composition, saved };
    const position = saved.positions[composition];
    let at = exactTemporalZero();
    try { assertExactTemporalValue(position!.at); at = position!.at; } catch { /* Missing or invalid stored position starts at zero. */ }
    restoring.current = true;
    const frame = navigationFrame.current;
    navigationFrame.current = undefined;
    const { scene } = session.timeline;
    // Returning from a nested composition can restore a fractional position.
    // Keep its original exact time if the saved playhead already matches.
    if (frame !== undefined && frame !== studioFramePosition(at, scene.editRate)) {
      at = studioPositionTime(frame, scene.editRate);
    }
    restoreRef.current({ at: clampStudioTime(at, scene),
      selection: editableSelection(session.timeline.scene, Array.isArray(position?.selection) ? position.selection.filter(id => typeof id === "string") : []),
      previewExpanded: initial ? saved.previewExpanded : value.previewExpanded,
    });
  }, [key, composition]);

  useEffect(() => {
    if (!key || !composition || !active.current) return;
    if (restoring.current) { restoring.current = false; return; }
    const saved = active.current.saved;
    saved.previewExpanded = value.previewExpanded;
    saved.positions[composition] = { at: value.at, selection: [...value.selection] };
    const write = () => { try { localStorage.setItem(key, JSON.stringify(saved)); } catch { /* The open editing session remains usable when browser storage is unavailable. */ } };
    const timer = setTimeout(write, 250);
    window.addEventListener("pagehide", write);
    return () => { clearTimeout(timer); write(); window.removeEventListener("pagehide", write); };
  }, [key, composition, value.at, value.selection, value.previewExpanded]);
}
