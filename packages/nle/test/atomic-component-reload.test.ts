import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createProjectManifest,
  createProjectPackageEnvironment,
  openProjectHost,
  openProjectResourceGateway,
  type HypitPackageModule,
  type ProjectComponentService,
  type ProjectPackageEnvironment,
} from "@hypit/project";
import { createNodeProjectFiles } from "@hypit/project/node";
import { openNodeProjectAssetService } from "@hypit/media/asset/service/node";
import { createNleProject, serializeNleProject, type NleProject } from "../src/index.js";
import { nleRenderContributionKind, type NleRenderContribution } from "../src/delivery/render-contribution.js";
import { nleComponentDefinitionKind } from "../src/surface/component-definition.js";
import { NleStudioProductSession } from "../src/session/host.js";

const frame = (n: number) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 24 } });

function makeComponentPackage(symbol: string): HypitPackageModule {
  const renderContribution: NleRenderContribution = {
    components: [{
      symbol,
      prepare: () => ({
        region: { x: 0, y: 0, width: 1280, height: 720 },
        visual: {
          kind: "canvas",
          setup: "return () => {};",
        },
      }),
    }],
  };
  return {
    package: "local/scene",
    contributions: [
      {
        kind: nleComponentDefinitionKind,
        value: {
          kind: nleComponentDefinitionKind,
          package: "local/scene",
          components: [{
            component: { package: "local/scene", symbol },
            role: "component",
            sourceTime: () => ({ kind: "timed" as const }),
          }],
        },
      },
      {
        kind: nleRenderContributionKind,
        value: renderContribution,
      },
    ],
    catalog: [],
  };
}

function makeProjectSvml(symbol: string): string {
  const base = createNleProject({
    id: "atomic-reload-test",
    name: "Atomic Reload Test",
    editRate: { numerator: 24, denominator: 1 },
    canvas: { width: 1280, height: 720 },
  });
  const comp = base.compositions[0]!;
  const project: NleProject = {
    ...base,
    compositions: [{
      ...comp,
      picture: {
        ...comp.picture,
        tracks: [{
          id: "track-1",
          name: "V1",
          role: "component",
          enabled: true,
          items: [{
            id: "item-1",
            kind: "present",
            source: "component",
            name: symbol,
            enabled: true,
            start: frame(0),
            duration: frame(48),
            sourceTime: {
              pieces: [{
                target: { start: frame(0), end: frame(48) },
                sourceAtStart: frame(0),
                rate: { numerator: 1, denominator: 1 },
              }],
            },
            component: { package: "local/scene", symbol },
            parameters: {},
            picture: {
              layout: { x: 0, y: 0, width: 1280, height: 720, fit: "contain" },
            },
          }],
        }],
      },
    }],
  };
  return serializeNleProject(project);
}

function createControllableComponentService(
  manifest: ReturnType<typeof createProjectManifest>,
  readSymbolOnDisk: () => string,
): ProjectComponentService {
  let generation = 1;
  let environment: ProjectPackageEnvironment = createProjectPackageEnvironment(manifest, [makeComponentPackage(readSymbolOnDisk())]);
  const listeners = new Set<(change: { readonly generation: number; readonly environment: ProjectPackageEnvironment; readonly diagnostics: readonly [] }) => void>();

  return {
    get generation() { return generation; },
    get environment() { return environment; },
    diagnostics: () => [],
    localComponents: () => [],
    packageDirectory: () => undefined,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async refresh() {
      generation += 1;
      environment = createProjectPackageEnvironment(manifest, [makeComponentPackage(readSymbolOnDisk())]);
      const change = { generation, environment, diagnostics: [] as const };
      for (const listener of listeners) listener(change);
    },
    close() { listeners.clear(); },
  };
}

async function createTempSession() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hypit-atomic-reload-")));
  await mkdir(root, { recursive: true });
  let diskComponentSymbol = "memento";
  const svmlPath = join(root, "timeline.svml");
  await writeFile(svmlPath, makeProjectSvml("memento"), "utf8");

  const manifest = createProjectManifest({ name: "Atomic Reload Test" });
  const components = createControllableComponentService(manifest, () => diskComponentSymbol);
  const files = createNodeProjectFiles(root);
  const assets = openNodeProjectAssetService({ root, files });
  const project = openProjectHost({
    boundary: { root, manifest },
    packages: components.environment,
    components,
    assets,
    files,
    resources: openProjectResourceGateway(assets),
    executionClients: [],
  });
  const session = await NleStudioProductSession.open({
    project,
    document: "timeline.svml",
    autoSave: false,
  });

  return {
    root,
    svmlPath,
    project,
    components,
    session,
    setDiskSymbol(symbol: string) { diskComponentSymbol = symbol; },
    async cleanup() {
      await session.close();
      await project.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("atomic custom component + SVML reload", () => {
  it("succeeds on explicit reload() when component symbol and SVML are replaced simultaneously (memento -> portrait)", async () => {
    const env = await createTempSession();
    try {
      env.setDiskSymbol("portrait");
      await writeFile(env.svmlPath, makeProjectSvml("portrait"), "utf8");

      const receipt = await env.session.reload();
      assert.equal(receipt.operation, "document.reload");

      const validated = await env.session.validate();
      assert.equal(validated.ok, true, `expected validation to pass, diagnostics: ${JSON.stringify(validated.diagnostics)}`);
      const observed = await env.session.observe({ kind: "timeline" });
      assert.equal(observed.kind, "timeline");
      const item = observed.value.scene.tracks[0]?.items[0];
      assert.equal(item?.id, "item-1");
      assert.equal(item?.display.title, "portrait");
    } finally {
      await env.cleanup();
    }
  });

  it("synchronizes clean SVML atomically when components.changed fires from watcher before reload()", async () => {
    const env = await createTempSession();
    try {
      env.setDiskSymbol("portrait");
      await writeFile(env.svmlPath, makeProjectSvml("portrait"), "utf8");

      await env.components.refresh();
      const validated = await env.session.validate();
      assert.equal(validated.ok, true, `expected validation to pass after watcher refresh, diagnostics: ${JSON.stringify(validated.diagnostics)}`);
      const observed = await env.session.observe({ kind: "timeline" });
      assert.equal(observed.kind, "timeline");
      const item = observed.value.scene.tracks[0]?.items[0];
      assert.equal(item?.id, "item-1");
      assert.equal(item?.display.title, "portrait");
    } finally {
      await env.cleanup();
    }
  });

  it("still validates cleanly when validate() runs directly after replacing both component and SVML", async () => {
    const env = await createTempSession();
    try {
      env.setDiskSymbol("portrait");
      await writeFile(env.svmlPath, makeProjectSvml("portrait"), "utf8");

      const validated = await env.session.validate();
      assert.equal(validated.ok, true, `expected direct validate() to pass, diagnostics: ${JSON.stringify(validated.diagnostics)}`);
    } finally {
      await env.cleanup();
    }
  });

  it("refreshes stale components when reopening a document whose SVML and components both changed on disk", async () => {
    const env = await createTempSession();
    try {
      await env.session.close();
      env.setDiskSymbol("portrait");
      await writeFile(env.svmlPath, makeProjectSvml("portrait"), "utf8");

      // Reopen before any fs.watch refresh runs: nleProjectOwnerProvider.open must refresh components first.
      const reopened = await NleStudioProductSession.open({
        project: env.project,
        document: "timeline.svml",
        autoSave: false,
      });
      try {
        const validated = await reopened.validate();
        assert.equal(validated.ok, true, `expected reopened session to validate cleanly, diagnostics: ${JSON.stringify(validated.diagnostics)}`);
        const observed = await reopened.observe({ kind: "timeline" });
        assert.equal(observed.kind, "timeline");
        assert.equal(observed.value.scene.tracks[0]?.items[0]?.display.title, "portrait");
      } finally {
        await reopened.close();
      }
    } finally {
      await env.project.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });
});
