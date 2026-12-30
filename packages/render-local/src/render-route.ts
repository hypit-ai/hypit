import type { RenderClientProfile } from "./hardware.js";

/**
 * Where the segments of one browser live and who joins them into a movie.
 * - `host`: the browser runs on this machine. Segments are files on Host disk and FFmpeg joins them.
 * - `browser`: the browser is remote. It keeps its segments and joins them itself, so no video is uploaded.
 *
 * This is the only place that turns "local or remote" into a behaviour.
 */
export type RenderRoute =
  | { readonly kind: "host" }
  | { readonly kind: "browser"; readonly browserId: string };

export function resolveRenderRoute(client: Pick<RenderClientProfile, "locality" | "browserId"> | undefined): RenderRoute {
  return client?.locality === "remote" ? { kind: "browser", browserId: client.browserId } : { kind: "host" };
}
