import { createContext } from "react";
import type { NleInspectorEditValue } from "@hypit/nle/surface";

export const InspectorDraftContext = createContext<((section: string, field: string,
  value: NleInspectorEditValue | undefined) => void) | undefined>(undefined);
