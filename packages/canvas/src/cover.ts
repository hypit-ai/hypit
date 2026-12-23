import type { CanvasDocument, MediaReference } from "./document.js";

function parseCreatedAtMs(iso: string | undefined): number {
  if (iso === undefined) return -1;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : -1;
}

/**
 * Select the most representative visual media asset from a Canvas document for an automatic project cover.
 * Priority:
 *  1. Most recently created `results[nodeId].current` visual output on an image/video recipe node.
 *  2. Most recently created available visual output in `results[nodeId].outputs`.
 *  3. Most recently added visual `media` node on the board.
 */
export function selectCanvasCoverAsset(
  document: CanvasDocument,
  isVisualAvailable: (path: string) => boolean,
): MediaReference | undefined {
  let bestCurrent: { readonly media: MediaReference; readonly time: number; readonly order: number } | undefined;
  let bestOutput: { readonly media: MediaReference; readonly time: number; readonly order: number; readonly outputIndex: number } | undefined;
  let lastMediaNode: MediaReference | undefined;

  for (let order = 0; order < document.nodes.length; order += 1) {
    const node = document.nodes[order]!;
    if (!("recipe" in node)) {
      if (isVisualAvailable(node.media.path)) {
        lastMediaNode = node.media;
      }
      continue;
    }
    if (node.media !== "image" && node.media !== "video") continue;
    const result = document.results[node.id];
    if (result === undefined) continue;
    const outputs = result.outputs ?? [];

    if (result.current?.kind === "media" && isVisualAvailable(result.current.media.path)) {
      const currentPath = result.current.media.path;
      let matchingTime = -1;
      for (let i = outputs.length - 1; i >= 0; i -= 1) {
        if (outputs[i]!.media.path === currentPath) {
          matchingTime = parseCreatedAtMs(outputs[i]!.createdAt);
          break;
        }
      }
      if (
        bestCurrent === undefined
        || matchingTime > bestCurrent.time
        || (matchingTime === bestCurrent.time && order >= bestCurrent.order)
      ) {
        bestCurrent = { media: result.current.media, time: matchingTime, order };
      }
    }

    for (let outputIndex = 0; outputIndex < outputs.length; outputIndex += 1) {
      const output = outputs[outputIndex]!;
      if (!isVisualAvailable(output.media.path)) continue;
      const time = parseCreatedAtMs(output.createdAt);
      if (
        bestOutput === undefined
        || time > bestOutput.time
        || (time === bestOutput.time && (order > bestOutput.order || (order === bestOutput.order && outputIndex >= bestOutput.outputIndex)))
      ) {
        bestOutput = { media: output.media, time, order, outputIndex };
      }
    }
  }

  return bestCurrent?.media ?? bestOutput?.media ?? lastMediaNode;
}
