import { join } from "node:path";
import type { ProjectUsageInspector } from "@hypit/application/node";
import { canvasNodeMedia } from "@hypit/canvas";
import { collectNleProjectComponents, flattenNleAllItems, indexNleProject, rootNleComposition } from "@hypit/nle";
import { componentAssets, componentOfferingTitle } from "@hypit/nle/pack/node";
import type { ProjectHost } from "@hypit/project";
import { dehydratePack } from "./packs/builtin.js";
import { listPackFiles } from "./packs/files.js";
import { readCanvasSnapshot, readNleSnapshot } from "./project-media.js";

/** Match the directory upload selection against the Component Service's loaded records. */
async function authoredComponents(project: ProjectHost): Promise<readonly string[]> {
  const records = project.components?.components() ?? [];
  if (!records.length) return [];
  const { root } = project.boundary;
  const { files } = await listPackFiles(join(root, "components"), { local: true });
  const selected = await dehydratePack(root, files.map(file => ({ ...file, path: `components/${file.path}` })));
  return records.filter(record => selected.some(file =>
    file.path === record.path || file.path.startsWith(`${record.path}/`))).map(record => record.component);
}

export const inspectProjectUsage: ProjectUsageInspector = async project => {
  const [timeline, canvas, catalog, names] = await Promise.all([
    readNleSnapshot(project), readCanvasSnapshot(project), project.assets.observe(), authoredComponents(project),
  ]);
  const environment = project.componentEnvironment;
  const used = new Set(timeline ? collectNleProjectComponents(timeline) : []);
  const references = new Set([
    ...(timeline ? indexNleProject(timeline).assetPaths() : []),
    ...(canvas ? canvas.nodes.flatMap(node => canvasNodeMedia(canvas, node).map(media => media.path)) : []),
    ...[...used].filter(name => environment.module(name)).flatMap(name => componentAssets(environment, name)),
  ]);
  return {
    hasTimeline: timeline !== undefined && flattenNleAllItems(rootNleComposition(timeline)).length > 0,
    hasCanvas: canvas !== undefined && canvas.nodes.length > 0,
    components: names.map(name => ({
      component: name,
      used: used.has(name),
      offerings: environment.offerings(name).map(entry => ({
        offering: entry.id,
        title: componentOfferingTitle(environment, entry),
        ...(entry.media?.poster === undefined ? {} : { poster: `components/${name}/${entry.media.poster}` }),
        ...(entry.media?.motion === undefined ? {} : { motion: `components/${name}/${entry.media.motion}` }),
      })),
    })),
    assets: catalog.entries.flatMap(entry => {
      if (entry.state !== "available") return [];
      const { path } = entry.reference;
      return [{ path, kind: entry.kind, ...(entry.size === undefined ? {} : { bytes: entry.size }), used: references.has(path) }];
    }),
  };
};
