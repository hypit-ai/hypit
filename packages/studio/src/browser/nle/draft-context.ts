import { createContext } from "react";
import type { NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import type { NleInspectorEditValue } from "@hypit/nle/surface";

export const InspectorDraftContext = createContext<((section: string, field: string,
  value: NleInspectorEditValue | undefined) => void) | undefined>(undefined);

export const ProjectAssetsContext = createContext<readonly NleStudioMediaEntry[]>([]);
