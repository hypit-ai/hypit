import { pictureNeedsColorSpaceTransform, type PictureInterpretation } from "@hypit/media";
import type { PictureDocument } from "../picture-program.js";
import type { PictureFrameSpan } from "../types.js";
import type { DecodedImage16, LoadedImageSource } from "./compositor/types.js";
import { tryDecode16BitPng } from "./png16-decoder.js";

/** Worker-side image asset decode cache and FontFace catalog manager. */

export type CatalogFrameSpanPair = { readonly start: number; readonly end: number };

type ImageNodeRecord = {
  readonly url: string;
  readonly needsCst: boolean;
  spans: CatalogFrameSpanPair[];
  started: boolean;
  disposed: boolean;
  bitmap: ImageBitmap | null;
  image16: DecodedImage16 | null;
  promise: Promise<void> | null;
};

type MutableFontFaceSet = FontFaceSet & {
  add?(font: FontFace): unknown;
  delete?(font: FontFace): unknown;
};

type LoadedFontRecord = {
  readonly key: string;
  readonly family: string;
  readonly face: FontFace;
  readonly loadPromise: Promise<FontFace>;
};

export type ImageAndFontCatalog = {
  syncImageNodes(): void;
  getImageBitmap(
    nodeId: string,
    node: { readonly url: string; readonly picture?: PictureInterpretation },
  ): LoadedImageSource | null;
  activateImages(selection: readonly PictureFrameSpan[] | undefined): void;
  ensureImageStarted(nodeId: string): void;
  waitStartedImages(signal?: AbortSignal): Promise<void>;
  decodeImages(frame: number, signal: AbortSignal, extraImageIds?: ReadonlySet<string>): Promise<unknown> | null;
  warmUpcomingImages(frame: number, horizon: number): void;
  syncFonts(): boolean;
  getFontCatalogKey(): string;
  isFontsDirty(): boolean;
  ensureFontsReady(signal?: AbortSignal): Promise<void>;
  dispose(): void;
};

export function createImageAndFontCatalog(deps: {
  readonly getDocument: () => PictureDocument;
  readonly getFrameCount: () => number;
  readonly resolveRuntimeUrl: (rawUrl: string) => string;
  readonly spansById: (id: string) => CatalogFrameSpanPair[];
  readonly inFrame: (spans: readonly CatalogFrameSpanPair[], frame: number) => boolean;
  readonly waitForFrame: <T>(value: Promise<T> | T, signal?: AbortSignal) => Promise<T>;
}): ImageAndFontCatalog {
  const { getDocument, getFrameCount, resolveRuntimeUrl, spansById, inFrame, waitForFrame } = deps;

  const spansOverlap = (values: readonly CatalogFrameSpanPair[], selection: readonly PictureFrameSpan[] | undefined): boolean =>
    selection === undefined || values.some(left => selection.some(right => left.start < right.endFrameExclusive && right.startFrame < left.end));

  const imageNodes = new Map<string, ImageNodeRecord>();

  function disposeImageRecord(rec: ImageNodeRecord): void {
    rec.disposed = true;
    if (rec.bitmap) {
      try { rec.bitmap.close(); } catch {}
      rec.bitmap = null;
    }
    rec.image16 = null;
    rec.promise = null;
  }

  function startImageLoad(rec: ImageNodeRecord): Promise<void> {
    if (rec.promise) return rec.promise;
    rec.started = true;
    const url = resolveRuntimeUrl(rec.url);
    const load = (async (): Promise<void> => {
      const response = await fetch(url);
      if (!response.ok) throw new Error("Cannot load image " + url + " (" + response.status + ").");
      const rawBuf = await response.arrayBuffer();
      const rawBytes = new Uint8Array(rawBuf);
      const decoded16 = await tryDecode16BitPng(rawBytes);
      if (rec.disposed) {
        throw new DOMException("Image load cancelled.", "AbortError");
      }
      if (decoded16 !== null) {
        rec.image16 = decoded16;
        return;
      }
      const mime = response.headers.get("content-type") || undefined;
      const blob = mime ? new Blob([rawBytes], { type: mime }) : new Blob([rawBytes]);
      const bitmapOptions: ImageBitmapOptions = rec.needsCst
        ? { colorSpaceConversion: "none", premultiplyAlpha: "none" }
        : { premultiplyAlpha: "none" };
      const bitmap = await createImageBitmap(blob, bitmapOptions);
      if (rec.disposed) {
        try { bitmap.close(); } catch {}
        throw new DOMException("Image load cancelled.", "AbortError");
      }
      rec.bitmap = bitmap;
    })();
    load.catch(() => {
      if (rec.promise === load) {
        rec.promise = null;
        rec.started = false;
      }
    });
    rec.promise = load;
    return load;
  }

  function syncImageNodes(): void {
    const compNodes = getDocument()?.compositor?.nodes || {};
    const liveIds = new Set<string>();
    for (const [id, node] of Object.entries(compNodes)) {
      if (node.kind !== "image") continue;
      liveIds.add(id);
      const prev = imageNodes.get(id);
      const nodeSpans = spansById(id);
      const needsCst = node.picture !== undefined && pictureNeedsColorSpaceTransform(node.picture);
      if (prev && prev.url === node.url && prev.needsCst === needsCst) {
        prev.spans = nodeSpans;
      } else {
        if (prev) disposeImageRecord(prev);
        imageNodes.set(id, {
          url: node.url,
          needsCst,
          spans: nodeSpans,
          started: false,
          disposed: false,
          bitmap: null,
          image16: null,
          promise: null,
        });
      }
    }
    for (const [id, rec] of [...imageNodes]) {
      if (!liveIds.has(id)) {
        disposeImageRecord(rec);
        imageNodes.delete(id);
      }
    }
  }

  function getImageBitmap(
    nodeId: string,
    node: { readonly url: string; readonly picture?: PictureInterpretation },
  ): LoadedImageSource | null {
    const needsCst = node.picture !== undefined && pictureNeedsColorSpaceTransform(node.picture);
    let rec = imageNodes.get(nodeId);
    if (!rec || rec.url !== node.url || rec.needsCst !== needsCst) {
      if (rec) disposeImageRecord(rec);
      rec = {
        url: node.url,
        needsCst,
        spans: spansById(nodeId),
        started: false,
        disposed: false,
        bitmap: null,
        image16: null,
        promise: null,
      };
      imageNodes.set(nodeId, rec);
    }
    if (!rec.started) void startImageLoad(rec);
    if (rec.image16) return { kind: "rgba16", image16: rec.image16, url: rec.url };
    if (rec.bitmap) return { kind: "bitmap", bitmap: rec.bitmap, url: rec.url };
    return null;
  }

  function activateImages(selection: readonly PictureFrameSpan[] | undefined): void {
    for (const rec of imageNodes.values()) {
      if (!rec.started && spansOverlap(rec.spans, selection)) {
        void startImageLoad(rec);
      }
    }
  }

  function ensureImageStarted(nodeId: string): void {
    const rec = imageNodes.get(nodeId);
    if (rec && !rec.started) void startImageLoad(rec);
  }

  async function waitStartedImages(signal?: AbortSignal): Promise<void> {
    const pendingImages = [...imageNodes.values()]
      .filter(rec => rec.started && rec.bitmap === null && rec.image16 === null && rec.promise !== null)
      .map(rec => waitForFrame(rec.promise!, signal));
    if (pendingImages.length > 0) await Promise.all(pendingImages);
  }

  function decodeImages(
    frame: number,
    signal: AbortSignal,
    extraImageIds?: ReadonlySet<string>,
  ): Promise<unknown> | null {
    if (imageNodes.size === 0) return null;
    const pending: Promise<void>[] = [];
    for (const [id, rec] of imageNodes) {
      if (!inFrame(rec.spans, frame) && !extraImageIds?.has(id)) continue;
      if ((rec.bitmap && rec.bitmap.width > 0) || (rec.image16 && rec.image16.width > 0)) continue;
      pending.push(waitForFrame(startImageLoad(rec), signal));
    }
    return pending.length ? Promise.all(pending) : null;
  }

  function warmUpcomingImages(frame: number, horizon: number): void {
    const end = Math.min(getFrameCount(), frame + horizon + 1);
    for (const rec of imageNodes.values()) {
      if (rec.started) continue;
      if (rec.spans.some(span => span.end > frame && span.start < end)) {
        void startImageLoad(rec);
      }
    }
  }

  const loadedFonts = new Map<string, LoadedFontRecord>();
  let fontCatalogKey = "";
  let fontsDirty = false;

  function getFontSet(): MutableFontFaceSet | undefined {
    const g = globalThis as { readonly fonts?: MutableFontFaceSet };
    return g.fonts;
  }

  function syncFonts(): boolean {
    const fontSet = getFontSet();
    const desired = new Map<string, { readonly font: PictureDocument["fonts"][number]; readonly url: string }>();
    const keyParts: string[] = [];
    for (const font of getDocument().fonts) {
      const url = resolveRuntimeUrl(font.url);
      const key = font.id + "|" + url + "|" + font.family + "|" + (font.weight ?? "") + "|" + (font.style ?? "") + "|" + (font.unicodeRange ?? "");
      desired.set(key, { font, url });
      keyParts.push(key);
    }
    let changed = false;
    for (const [key, rec] of [...loadedFonts]) {
      if (!desired.has(key)) {
        try { fontSet?.delete?.(rec.face); } catch {}
        loadedFonts.delete(key);
        changed = true;
      }
    }
    for (const [key, { font, url }] of desired) {
      if (loadedFonts.has(key)) continue;
      const descriptors: FontFaceDescriptors = {};
      if (font.weight !== undefined) descriptors.weight = font.weight;
      if (font.style !== undefined) descriptors.style = font.style;
      if (font.unicodeRange !== undefined) descriptors.unicodeRange = font.unicodeRange;
      const face = new FontFace(font.family, "url(" + JSON.stringify(url) + ")", descriptors);
      fontSet?.add?.(face);
      const loadPromise = face.load();
      loadPromise.catch(() => {});
      loadedFonts.set(key, { key, family: font.family, face, loadPromise });
      changed = true;
    }
    fontCatalogKey = keyParts.join(";");
    if (changed) fontsDirty = true;
    return changed;
  }

  function getFontCatalogKey(): string {
    return fontCatalogKey;
  }

  function isFontsDirty(): boolean {
    return fontsDirty;
  }

  async function ensureFontsReady(signal?: AbortSignal): Promise<void> {
    if (!fontsDirty) return;
    const pending = [...loadedFonts.values()].map(rec => rec.loadPromise.catch(err => {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error("Cannot load font " + rec.family + ": " + msg, { cause: err });
    }));
    if (pending.length > 0) {
      await waitForFrame(Promise.all(pending), signal);
    }
    const fontSet = getFontSet();
    if (fontSet) {
      await waitForFrame(fontSet.ready, signal);
    }
    for (const rec of loadedFonts.values()) {
      if (rec.face.status === "error") throw new Error("Cannot load font " + rec.family);
    }
    fontsDirty = false;
  }

  function dispose(): void {
    for (const rec of imageNodes.values()) disposeImageRecord(rec);
    imageNodes.clear();
    const fontSet = getFontSet();
    for (const rec of loadedFonts.values()) {
      try { fontSet?.delete?.(rec.face); } catch {}
    }
    loadedFonts.clear();
  }

  syncImageNodes();
  syncFonts();

  return {
    syncImageNodes,
    getImageBitmap,
    activateImages,
    ensureImageStarted,
    waitStartedImages,
    decodeImages,
    warmUpcomingImages,
    syncFonts,
    getFontCatalogKey,
    isFontsDirty,
    ensureFontsReady,
    dispose,
  };
}
