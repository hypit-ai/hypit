import { join } from "node:path";
import { isUnchangedBuiltin } from "@hypit/nle/pack/node";
import { discoverProjectComponents, type DiscoveredProjectComponent } from "@hypit/project/node";

/** The components in a directory that a Pack takes along: those that do not come with Hypit or that somebody changed. */
export async function findOwnComponents(directory: string): Promise<readonly DiscoveredProjectComponent[]> {
  const found = await discoverProjectComponents(join(directory, "components"));
  const unchanged = await Promise.all(found.map(isUnchangedBuiltin));
  return found.filter((_, index) => !unchanged[index]);
}
