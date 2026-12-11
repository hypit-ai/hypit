import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProjectMediaCatalog } from "@hypit/media/asset/service";
import type { NleProject } from "../src/index.js";
import { renderedPreviewVersion, timelinePreviewSources } from "../src/session/timeline-media.js";

const t = (seconds: number) => ({ ticks: String(seconds), timeBase: { numerator: 1, denominator: 1 } });
const linear = (durationSec: number) => ({
  pieces: [{
    kind: "affine" as const,
    target: { start: t(0), end: t(durationSec) },
    sourceAtStart: t(0),
    rate: { numerator: 1, denominator: 1 },
  }],
});

function makeCatalog(overrides?: {
  generation?: number;
  videoVersion?: string;
  audioVersion?: string;
  extraEntry?: boolean;
}): ProjectMediaCatalog {
  const entries: ProjectMediaCatalog["entries"] = [
    {
      state: "available",
      reference: { path: "media/clip.mp4" },
      kind: "video",
      mediaType: "video/mp4",
      adoptedAt: "2026-01-01T00:00:00Z",
      displayName: "clip.mp4",
      family: "video",
      duration: t(10),
      picture: { kind: "signal", codedWidth: 1920, codedHeight: 1080, rotationDegrees: 0, displayAspectRatio: 16 / 9, version: overrides?.videoVersion ?? "pic-v1" },
      audio: true,
      audioVersion: overrides?.audioVersion ?? "aud-v1",
    },
    ...(overrides?.extraEntry ? [{
      state: "available" as const,
      reference: { path: "media/unrelated.mp4" },
      kind: "video" as const,
      mediaType: "video/mp4",
      adoptedAt: "2026-01-02T00:00:00Z",
      displayName: "unrelated.mp4",
      family: "video" as const,
      duration: t(5),
      picture: { kind: "signal" as const, codedWidth: 1920, codedHeight: 1080, rotationDegrees: 0 as const, displayAspectRatio: 16 / 9, version: "other-v1" },
      audio: true,
      audioVersion: "other-aud-v1",
    }] : []),
  ];
  return {
    generation: overrides?.generation ?? 1,
    entries,
  };
}

function makeProject(): NleProject {
  return {
    format: "hypit.nle-project",
    id: "proj-1",
    name: "Test Project",
    rootComposition: "root",
    editRate: { numerator: 24, denominator: 1 },
    parameterRecords: [
      { id: "rec-logo", name: "Logo Style", component: { package: "@hypit/picture-elements", symbol: "hypit-logo" }, group: "style", parameters: { color: "#f4ad38" } },
    ],
    compositions: [
      {
        id: "root",
        name: "Root",
        picture: {
          canvas: { width: 1280, height: 720 },
          tracks: [
            {
              id: "track-sticker",
              name: "Sticker Track",
              role: "sticker",
              enabled: true,
              items: [
                {
                  id: "logo-1",
                  name: "Hypit Logo",
                  kind: "present",
                  source: "component",
                  start: t(5),
                  duration: t(5),
                  enabled: true,
                  sourceTime: linear(5),
                  component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                  parameters: { variant: "mark" },
                  parameterRefs: ["rec-logo"],
                  picture: {
                    layout: { x: 100, y: 200, width: 180, height: 180, fit: "fill" },
                  },
                },
              ],
            },
            {
              id: "track-nested-pic",
              role: "picture",
              enabled: true,
              items: [
                {
                  id: "nested-pic-1",
                  kind: "present",
                  source: "composition",
                  composition: "child",
                  start: t(0),
                  duration: t(10),
                  enabled: true,
                  sourceTime: linear(10),
                  picture: { layout: { x: 0, y: 0, width: 1280, height: 720, fit: "contain" } },
                },
              ],
            },
          ],
          transitions: [],
        },
        audio: {
          tracks: [
            {
              id: "track-nested-aud",
              enabled: true,
              items: [
                {
                  id: "nested-aud-1",
                  kind: "present",
                  source: "composition",
                  composition: "child",
                  start: t(0),
                  duration: t(10),
                  enabled: true,
                  sourceTime: linear(10),
                },
              ],
            },
          ],
          buses: [{ id: "master", name: "Master", enabled: true }],
          crossfades: [],
        },
        groups: [],
      },
      {
        id: "child",
        name: "Child Comp",
        picture: {
          canvas: { width: 1280, height: 720 },
          tracks: [
            {
              id: "child-v1",
              name: "Video 1",
              role: "picture",
              enabled: true,
              items: [
                {
                  id: "child-clip-v",
                  name: "Clip V",
                  kind: "present",
                  source: "media",
                  asset: { path: "media/clip.mp4" },
                  start: t(0),
                  duration: t(10),
                  enabled: true,
                  sourceTime: linear(10),
                  picture: { layout: { x: 0, y: 0, width: 1280, height: 720, fit: "contain" } },
                },
              ],
            },
          ],
          transitions: [],
        },
        audio: {
          tracks: [
            {
              id: "child-a1",
              name: "Audio 1",
              enabled: true,
              gain: 1,
              items: [
                {
                  id: "child-clip-a",
                  name: "Clip A",
                  kind: "present",
                  source: "media",
                  asset: { path: "media/clip.mp4" },
                  start: t(0),
                  duration: t(10),
                  enabled: true,
                  sourceTime: linear(10),
                },
              ],
            },
          ],
          buses: [{ id: "master", name: "Master", enabled: true }],
          crossfades: [],
        },
        groups: [],
      },
    ],
  };
}

describe("timeline-media content-addressed preview versions", () => {
  it("keeps component preview version and local [0, duration) range invariant across move, track change, disable, layout, and unrelated catalog imports", () => {
    const base = makeProject();
    const catalog = makeCatalog();
    const target = { kind: "component", composition: "root", item: "logo-1" } as const;
    const baseVersion = renderedPreviewVersion(base, catalog, 0, target, "picture");

    const baseSources = timelinePreviewSources(base, base.compositions[0]!, catalog, {
      media: true, renderedPicture: true, renderedAudio: true, fileGeneration: 0,
    });
    const logoPic = baseSources["logo-1"]?.picture;
    assert.ok(logoPic !== undefined && "range" in logoPic);
    assert.deepEqual(logoPic.range, { start: t(0), end: t(5) });

    // Move horizontally, move to another sticker track, disable, rename, change canvas layout, import unrelated media
    const moved = structuredClone(base);
    const stickerTrack = moved.compositions[0]!.picture.tracks[0]!;
    (stickerTrack as { id: string }).id = "track-sticker-new";
    (stickerTrack as { name?: string }).name = "Renamed Sticker Track";
    const logoItem = stickerTrack.items[0]!;
    if (logoItem.kind === "present" && logoItem.source === "component") {
      (logoItem as { start: typeof t extends (...a: never[]) => infer R ? R : never }).start = t(22);
      (logoItem as { enabled: boolean }).enabled = false;
      (logoItem as { name?: string }).name = "Renamed Logo";
      (logoItem.picture as { layout: unknown }).layout = { x: 400, y: 500, width: 320, height: 320, fit: "contain" };
    }
    const catalogWithUnrelated = makeCatalog({ generation: 99, extraEntry: true });

    const movedVersion = renderedPreviewVersion(moved, catalogWithUnrelated, 0, target, "picture");
    assert.equal(movedVersion, baseVersion, "moving/re-tracking/disabling/layout/unrelated import must not invalidate component preview");

    // True visual edits MUST invalidate
    const colorChanged: NleProject = {
      ...structuredClone(base),
      parameterRecords: [
        { id: "rec-logo", name: "Logo Style", component: { package: "@hypit/picture-elements", symbol: "hypit-logo" }, group: "style", parameters: { color: "#ff0000" } },
      ],
    };
    assert.notEqual(renderedPreviewVersion(colorChanged, catalog, 0, target, "picture"), baseVersion);

    const paramChanged = structuredClone(base);
    const pItem = paramChanged.compositions[0]!.picture.tracks[0]!.items[0]!;
    if (pItem.kind === "present" && pItem.source === "component") {
      (pItem as { parameters: Record<string, unknown> }).parameters = { variant: "full" };
    }
    assert.notEqual(renderedPreviewVersion(paramChanged, catalog, 0, target, "picture"), baseVersion);

    const durationChanged = structuredClone(base);
    (durationChanged.compositions[0]!.picture.tracks[0]!.items[0]! as { duration: ReturnType<typeof t> }).duration = t(8);
    assert.notEqual(renderedPreviewVersion(durationChanged, catalog, 0, target, "picture"), baseVersion);

    assert.notEqual(renderedPreviewVersion(base, catalog, 1, target, "picture"), baseVersion, "fileGeneration bump must invalidate");
  });

  it("isolates nested composition picture vs audio versions and ignores non-render UI metadata and unrelated catalog imports", () => {
    const base = makeProject();
    const catalog = makeCatalog();
    const target = { kind: "composition", composition: "child" } as const;
    const basePic = renderedPreviewVersion(base, catalog, 0, target, "picture");
    const baseAud = renderedPreviewVersion(base, catalog, 0, target, "audio");
    assert.notEqual(basePic, baseAud);

    // Non-render metadata edits + unrelated catalog import => BOTH unchanged
    const metaOnly = structuredClone(base);
    const child = metaOnly.compositions[1]!;
    (child as { name: string }).name = "Renamed Comp";
    (child.picture.tracks[0]! as { name?: string }).name = "Renamed Video";
    (child.audio.tracks[0]! as { name?: string }).name = "Renamed Audio";
    (child.audio.buses[0]! as { name: string }).name = "Renamed Master";
    (child as { groups: readonly { readonly id: string; readonly items: readonly string[] }[] }).groups = [{ id: "g1", items: ["child-clip-v", "child-clip-a"] }];
    const catUnrelated = makeCatalog({ generation: 42, extraEntry: true });
    assert.equal(renderedPreviewVersion(metaOnly, catUnrelated, 0, target, "picture"), basePic);
    assert.equal(renderedPreviewVersion(metaOnly, catUnrelated, 0, target, "audio"), baseAud);

    // Audio-only edit (gain change, same duration) => picture UNCHANGED, audio CHANGED
    const audioEdit = structuredClone(base);
    (audioEdit.compositions[1]!.audio.tracks[0]! as { gain?: number }).gain = 0.5;
    assert.equal(renderedPreviewVersion(audioEdit, catalog, 0, target, "picture"), basePic);
    assert.notEqual(renderedPreviewVersion(audioEdit, catalog, 0, target, "audio"), baseAud);

    // Picture-only edit (layout change, same duration) => audio UNCHANGED, picture CHANGED
    const picEdit = structuredClone(base);
    const vItem = picEdit.compositions[1]!.picture.tracks[0]!.items[0]!;
    if (vItem.kind === "present" && vItem.source === "media") {
      (vItem.picture as { layout: unknown }).layout = { x: 50, y: 50, width: 640, height: 360, fit: "fill" };
    }
    assert.notEqual(renderedPreviewVersion(picEdit, catalog, 0, target, "picture"), basePic);
    assert.equal(renderedPreviewVersion(picEdit, catalog, 0, target, "audio"), baseAud);

    // Referenced media version change invalidates ONLY its corresponding medium
    const picAssetBump = makeCatalog({ generation: 2, videoVersion: "pic-v2", audioVersion: "aud-v1" });
    assert.notEqual(renderedPreviewVersion(base, picAssetBump, 0, target, "picture"), basePic);
    assert.equal(renderedPreviewVersion(base, picAssetBump, 0, target, "audio"), baseAud);

    const audAssetBump = makeCatalog({ generation: 2, videoVersion: "pic-v1", audioVersion: "aud-v2" });
    assert.equal(renderedPreviewVersion(base, audAssetBump, 0, target, "picture"), basePic);
    assert.notEqual(renderedPreviewVersion(base, audAssetBump, 0, target, "audio"), baseAud);
  });
});
