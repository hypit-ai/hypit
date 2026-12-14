import { findNleComposition } from "../project.js";
import type { NleItem, NleProject } from "../types.js";

export function resolveNleItemTitle(project: NleProject, item: NleItem, observedTitle?: string): string {
  const authored = item.name?.trim();
  if (authored !== undefined && authored.length > 0) return authored;
  if (item.kind === "adjust") {
    const base = observedTitle ?? item.processes[0]?.operator.symbol ?? "Adjust";
    return item.processes.length > 1 ? `${base} +${item.processes.length - 1}` : base;
  }
  if (item.source === "composition") return findNleComposition(project, item.composition).name;
  if (item.source === "component") return observedTitle ?? item.component.symbol;
  return observedTitle ?? item.asset.path.split("/").at(-1)!.replace(/\.media\.json$/u, "");
}
