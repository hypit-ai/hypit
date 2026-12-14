import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openApplicationHost } from "@hypit/application";
import { openNodeApplicationStateStore } from "@hypit/application/node";
import {
  createProjectManifest,
  createProjectPackageEnvironment,
  openProjectHost,
  openProjectResourceGateway,
  type HypitPackageModule,
  type ProjectComponentService,
} from "@hypit/project";
import { createNodeProjectFiles } from "@hypit/project/node";
import { openNodeProjectAssetService } from "@hypit/media/asset/service/node";
import { createNleProject, serializeNleProject } from "../src/index.js";
import { nleRenderContributionKind } from "../src/delivery/render-contribution.js";
import { nleComponentDefinitionKind } from "../src/surface/component-definition.js";
import { NleStudioProductSession } from "../src/session/host.js";

describe("Global single-owner previewQuality preference", () => {
  it("persists previewQuality in ApplicationSettings with default 'auto' and validates across restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-app-preview-quality-"));
    try {
      const store1 = openNodeApplicationStateStore({
        dataRoot: dir,
        defaultProjectsDir: join(dir, "projects"),
      });
      assert.equal(store1.settings().previewQuality, "auto");
      assert.equal(store1.settings().previewTransport, "realtime");

      const host1 = openApplicationHost({
        projects: {
          identify: async () => { throw new Error("unused"); },
          open: async () => { throw new Error("unused"); },
        },
        state: store1,
      });
      const updated = await host1.updateSettings({ previewQuality: "quarter", previewTransport: "render-locked" });
      assert.equal(updated.previewQuality, "quarter");
      assert.equal(updated.previewTransport, "render-locked");
      await host1.close();

      const store2 = openNodeApplicationStateStore({
        dataRoot: dir,
        defaultProjectsDir: join(dir, "projects"),
      });
      assert.equal(store2.settings().previewQuality, "quarter");
      assert.equal(store2.settings().previewTransport, "render-locked");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializes NleStudioProductSession directly at initialPreviewTier without a full-tier bounce", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "hypit-nle-initial-tier-")));
    try {
      await mkdir(root, { recursive: true });
      const base = createNleProject({
        id: "tier-test",
        name: "Tier Test",
        compositionId: "main",
        editRate: { numerator: 24, denominator: 1 },
        canvas: { width: 1920, height: 1080 },
      });
      const frame = (n: number) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 24 } });
      const projectDoc = {
        ...base,
        compositions: [{
          ...base.compositions[0]!,
          picture: {
            ...base.compositions[0]!.picture,
            tracks: [{
              id: "track-1",
              name: "V1",
              role: "component" as const,
              enabled: true,
              items: [{
                id: "clip-1",
                kind: "present" as const,
                source: "component" as const,
                name: "Card",
                enabled: true,
                start: frame(0),
                duration: frame(24),
                sourceTime: {
                  pieces: [{
                    target: { start: frame(0), end: frame(24) },
                    sourceAtStart: frame(0),
                    rate: { numerator: 1, denominator: 1 },
                  }],
                },
                component: { package: "local/scene", symbol: "Card" },
                parameters: {},
                picture: {
                  layout: { x: 0, y: 0, width: 1920, height: 1080, fit: "contain" as const },
                },
              }],
            }],
          },
        }],
      };
      await writeFile(join(root, "timeline.svml"), serializeNleProject(projectDoc), "utf8");
      const manifest = createProjectManifest({ name: "Tier Test" });
      const pkg: HypitPackageModule = {
        package: "local/scene",
        contributions: [
          {
            kind: nleComponentDefinitionKind,
            value: {
              kind: nleComponentDefinitionKind,
              package: "local/scene",
              components: [{
                component: { package: "local/scene", symbol: "Card" },
                role: "component",
                sourceTime: () => ({ kind: "timed" as const }),
              }],
            },
          },
          {
            kind: nleRenderContributionKind,
            value: {
              components: [{
                symbol: "Card",
                prepare: () => ({
                  region: { x: 0, y: 0, width: 1920, height: 1080 },
                  visual: { kind: "canvas", setup: "return () => {};" },
                }),
              }],
            },
          },
        ],
        catalog: [],
      };
      const env = createProjectPackageEnvironment(manifest, [pkg]);
      const components: ProjectComponentService = {
        generation: 1,
        environment: env,
        diagnostics: () => [],
        localComponents: () => [],
        packageDirectory: () => undefined,
        subscribe: () => () => {},
        refresh: async () => {},
        close: () => {},
      };
      const files = createNodeProjectFiles(root);
      const assets = openNodeProjectAssetService({ root, files });
      const host = openProjectHost({
        boundary: { root, manifest },
        packages: env,
        components,
        assets,
        files,
        resources: openProjectResourceGateway(assets),
        executionClients: [],
      });
      const session = await NleStudioProductSession.open({
        project: host,
        document: "timeline.svml",
        autoSave: false,
        initialPreviewTier: "quarter",
        frameExecutor: {
          capture: async () => { throw new Error("unused"); },
        },
      });
      try {
        const opened = await session.observe({ kind: "open" });
        assert.equal(opened.kind, "open");
        assert.equal(opened.value.preview.state, "available");
        assert.equal(opened.value.preview.programme?.tier, "quarter");
      } finally {
        session.close();
        host.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes per-tab localStorage preview settings and reporter TTL workaround from Studio.tsx and preview-quality.ts", async () => {
    const studioSrc = await readFile(join(import.meta.dirname, "../../studio/src/browser/nle/Studio.tsx"), "utf8");
    const qualitySrc = await readFile(join(import.meta.dirname, "../../studio/src/browser/nle/preview-quality.ts"), "utf8");
    assert.equal(studioSrc.includes("hypit:nle:preview-tier"), false);
    assert.equal(studioSrc.includes("hypit:nle:preview-transport"), false);
    assert.equal(studioSrc.includes("syncedInitialTier"), false);
    assert.equal(studioSrc.includes("previewQuality"), true);
    assert.equal(studioSrc.includes("previewTransport"), true);
    assert.equal(qualitySrc.includes("localStorage"), false);
    assert.equal(qualitySrc.includes("navigator.locks"), true);
  });
});
