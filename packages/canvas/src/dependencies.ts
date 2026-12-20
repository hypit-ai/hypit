import { bindingValues, type CanvasDocument, type CanvasNode, type CanvasRecipeNode } from "./document.js";

/** The upstream cards a recipe reads: every binding that names another card. */
export function sourcesOf(node: CanvasNode | undefined): readonly string[] {
  return node && "recipe" in node
    ? Object.values(node.recipe.inputs).flatMap(bindingValues).flatMap(value => "from" in value ? [value.from.node] : []) : [];
}

/** The Project Media paths a recipe reads, directly, through a Media card, or through an upstream recipe's selected media. */
function mediaPathsOf(document: CanvasDocument, node: CanvasRecipeNode, nodes: ReadonlyMap<string, CanvasNode>): readonly string[] {
  const paths = new Set<string>();
  for (const binding of Object.values(node.recipe.inputs)) {
    for (const value of bindingValues(binding)) {
      if ("media" in value) paths.add(value.media.path);
      else if ("from" in value) {
        const source = nodes.get(value.from.node);
        if (source !== undefined && !("recipe" in source)) paths.add(source.media.path);
        else if (source !== undefined) {
          const current = Object.hasOwn(document.results, source.id) ? document.results[source.id]?.current : undefined;
          if (current?.kind === "media") paths.add(current.media.path);
        }
      }
    }
  }
  return [...paths];
}

/** Recipe cards whose request reads these Project Media paths; every media reader when no paths are named. */
export function mediaReaders(document: CanvasDocument, paths?: ReadonlySet<string>): readonly string[] {
  const nodes = new Map(document.nodes.map(node => [node.id, node]));
  return document.nodes.flatMap(node => {
    if (!("recipe" in node)) return [];
    const reads = mediaPathsOf(document, node, nodes);
    return reads.some(path => paths === undefined || paths.has(path)) ? [node.id] : [];
  });
}
