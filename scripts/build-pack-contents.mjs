/**
 * Last step of building a component package that ships as a bundled Pack. Run in the package directory, it
 * writes `pack/contents.json`: the category of each card in `pack/display.json`, taken from the Offering it shows.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createNleStudioPackageBridge, nleOfferingCategories } from "@hypit/nle/session";
import { createProjectManifest, createProjectPackageEnvironment, parsePackDisplay } from "@hypit/project";

const packageDirectory = process.cwd();
const packFiles = join(packageDirectory, "pack");
const display = parsePackDisplay(JSON.parse(await readFile(join(packFiles, "display.json"), "utf8")), undefined, { strict: true });
const { hypitPackage } = await import(pathToFileURL(join(packageDirectory, "dist", "hypit.js")).href);
const environment = createProjectPackageEnvironment(createProjectManifest({ name: display.packId }), [hypitPackage]);
const categories = new Map(nleOfferingCategories(createNleStudioPackageBridge(environment))
  .map(entry => [`${entry.package}#${entry.offering}`, entry.category]));

const cards = {};
for (const card of display.cards) {
  const category = card.kind === "offering" ? categories.get(`${card.package}#${card.offering}`) : undefined;
  if (category === undefined) {
    throw new Error(`Card "${card.id}" of ${display.packId} must show an Offering of ${hypitPackage.package}.`);
  }
  for (const path of Object.values(card.preview ?? {})) {
    if (!existsSync(join(packFiles, path))) {
      throw new Error(`Card "${card.id}" of ${display.packId} has no preview file ${path}.`);
    }
  }
  cards[card.id] = { category };
}
await writeFile(join(packFiles, "contents.json"), `${JSON.stringify({ cards }, null, 2)}\n`);
console.log(`Wrote contents of ${display.packId} (${display.cards.length} cards).`);
