import { findNleComposition } from "../project.js";
import type { NleItem, NleProject } from "../types.js";

export function resolveNleItemTitle(project: NleProject, item: NleItem, observedTitle?: string): string {
  if (item.kind === "layout") return item.path.split("/").at(-1)!;
  if (item.kind === "adjust") return observedTitle ?? item.operator.symbol;
  if (item.source === "composition") return findNleComposition(project, item.composition).name;
  if (item.source === "component") return observedTitle ?? item.component.symbol;
  return observedTitle ?? item.asset.path.split("/").at(-1)!.replace(/\.media\.json$/u, "");
}
