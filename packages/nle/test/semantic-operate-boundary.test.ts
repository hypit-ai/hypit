import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createProjectManifest,
  createProjectPackageEnvironment,
  openProjectHost,
  openProjectResourceGateway,
  type ProjectComponentService,
} from "@hypit/project";
import { createNodeProjectFiles } from "@hypit/project/node";
import { openNodeProjectAssetService } from "@hypit/media/asset/service/node";
import { createNleProject, serializeNleProject, type NleProject } from "../src/index.js";
import { NleStudioProductSession } from "../src/session/host.js";

const frame = (n: number) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 24 } });
const linearTime = (durationFrames: number) => ({
  pieces: [{
    target: { start: frame(0), end: frame(durationFrames) },
    sourceAtStart: frame(0),
    rate: { numerator: 1, denominator: 1 },
  }],
});

async function openTempSession() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hypit-semantic-op-")));
  await mkdir(root, { recursive: true });
  const base = createNleProject({
    id: "semantic-op-test",
    name: "Semantic Op Test",
    editRate: { numerator: 24, denominator: 1 },
    canvas: { width: 1280, height: 720 },
  });
  const comp = base.compositions[0]!;
  const projectDoc: NleProject = {
    ...base,
    compositions: [{
      ...comp,
      picture: {
        ...comp.picture,
        tracks: [{
          id: "pic-1",
          name: "V1",
          role: "picture",
          enabled: true,
          items: [
            {
              id: "c1",
              kind: "present",
              source: "media",
              asset: { path: "assets/c1.media.json" },
              start: frame(0),
              duration: frame(48),
              enabled: true,
              sourceTime: linearTime(48),
              picture: { layout: { x: 0, y: 0, width: 1280, height: 720, fit: "contain" } },
            },
            {
              id: "c2",
              kind: "present",
              source: "media",
              asset: { path: "assets/c2.media.json" },
              start: frame(48),
              duration: frame(48),
              enabled: true,
              sourceTime: linearTime(48),
              picture: { layout: { x: 0, y: 0, width: 1280, height: 720, fit: "contain" } },
            },
          ],
        }],
      },
      audio: {
        ...comp.audio,
        tracks: [{
          id: "aud-1",
          name: "A1",
          enabled: true,
          gain: 1,
          items: [],
        }],
      },
    }],
  };
  await writeFile(join(root, "timeline.svml"), serializeNleProject(projectDoc), "utf8");

  const manifest = createProjectManifest({ name: "Semantic Op Test" });
  const environment = createProjectPackageEnvironment(manifest, []);
  const components: ProjectComponentService = {
    generation: 1,
    environment,
    diagnostics: () => [],
    localComponents: () => [],
    packageDirectory: () => undefined,
    subscribe: () => () => {},
    async refresh() {},
    close() {},
  };
  const files = createNodeProjectFiles(root);
  const assets = openNodeProjectAssetService({ root, files });
  const project = openProjectHost({
    boundary: { root, manifest },
    packages: environment,
    components,
    assets,
    files,
    resources: openProjectResourceGateway(assets),
    executionClients: [],
  });
  const session = await NleStudioProductSession.open({ project, document: "timeline.svml", autoSave: false });
  return { root, session, compositionId: comp.id };
}

describe("semantic NLE operate boundary (zero frontend raw NleCommand)", () => {
  it("supports item.setEnabled, track.update, group.link/unlink, composition CRUD, and project.update with backend-owned IDs and Undo/Redo", async () => {
    const { root, session, compositionId } = await openTempSession();
    try {
      const readOpen = async () => {
        const res = await session.observe({ kind: "open" });
        if (res.kind !== "open") throw new Error("Expected open projection");
        return res.value;
      };
      const ctx = async () => {
        const current = await readOpen();
        return {
          composition: current.timeline.scene.composition,
          expectedProjectRevision: current.status.projectRevision,
        };
      };

      // 1. item.setEnabled + Undo/Redo
      await session.operate({ ...(await ctx()), kind: "item.setEnabled", item: "c1", enabled: false });
      assert.equal((await readOpen()).timeline.scene.tracks[0]!.items[0]!.enabled, false);
      session.command({ kind: "project.undo", expectedProjectRevision: (await ctx()).expectedProjectRevision });
      assert.equal((await readOpen()).timeline.scene.tracks[0]!.items[0]!.enabled, true);
      session.command({ kind: "project.redo", expectedProjectRevision: (await ctx()).expectedProjectRevision });
      assert.equal((await readOpen()).timeline.scene.tracks[0]!.items[0]!.enabled, false);
      await session.operate({ ...(await ctx()), kind: "item.setEnabled", item: "c1", enabled: true });

      // 2. track.update (picture visibility + audio mute/gain)
      await session.operate({ ...(await ctx()), kind: "track.update", track: "pic-1", enabled: false });
      assert.equal((await readOpen()).timeline.scene.tracks.find(t => t.id === "pic-1")!.enabled, false);
      await session.operate({ ...(await ctx()), kind: "track.update", track: "aud-1", enabled: false, gain: 0.5 });
      assert.equal((await readOpen()).timeline.scene.tracks.find(t => t.id === "aud-1")!.enabled, false);

      // 3. group.link (backend generates group-* ID) + group.unlink
      const linked = await session.operate({ ...(await ctx()), kind: "group.link", items: ["c1", "c2"] });
      const groupId = linked.result?.group;
      assert.ok(typeof groupId === "string" && groupId.startsWith("group-"), `Expected backend-generated group ID, got ${String(groupId)}`);
      assert.equal((await readOpen()).timeline.scene.groups.some(g => g.id === groupId), true);
      await session.operate({ ...(await ctx()), kind: "group.unlink", group: groupId, items: ["c1", "c2"] });
      assert.equal((await readOpen()).timeline.scene.groups.some(g => g.id === groupId), false);

      // 4. composition.update (name + canvas) & project.update (editRate)
      await session.operate({ ...(await ctx()), kind: "composition.update", name: "Renamed Main", canvas: { width: 1920, height: 1080 } });
      const compAfterUpdate = (await readOpen()).timeline.compositions.find(c => c.id === compositionId)!;
      assert.equal(compAfterUpdate.name, "Renamed Main");
      assert.deepEqual(compAfterUpdate.canvas, { width: 1920, height: 1080 });

      await session.operate({ ...(await ctx()), kind: "project.update", editRate: { numerator: 30, denominator: 1 } });
      assert.deepEqual((await readOpen()).timeline.scene.editRate, { numerator: 30, denominator: 1 });

      // 5. composition.create (backend generates composition-* ID) + move + project.update(rootComposition) + remove
      const created = await session.operate({ ...(await ctx()), kind: "composition.create", name: "Second", width: 1080, height: 1920 });
      const secondId = created.result?.composition;
      assert.ok(typeof secondId === "string" && secondId.startsWith("composition-"), `Expected backend-generated composition ID, got ${String(secondId)}`);
      await session.operate({ ...(await ctx()), kind: "composition.move", target: secondId, before: compositionId });
      assert.equal((await readOpen()).timeline.compositions[0]!.id, secondId);
      await session.operate({ ...(await ctx()), kind: "project.update", rootComposition: secondId });
      assert.equal((await readOpen()).project.rootComposition, secondId);
      await session.operate({ ...(await ctx()), kind: "project.update", rootComposition: compositionId });
      await session.operate({ ...(await ctx()), kind: "composition.remove", target: secondId });
      assert.equal((await readOpen()).timeline.compositions.some(c => c.id === secondId), false);
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("static invariant: packages/studio/src/browser/nle never calls transact(, sends project.transact, imports NleCommand, or mints domain IDs", async () => {
    const dir = join(process.cwd(), "packages/studio/src/browser/nle");
    const files = (await readdir(dir)).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));
    for (const file of files) {
      const src = await readFile(join(dir, file), "utf8");
      assert.doesNotMatch(src, /\btransact\s*\(/, `${file} must not call raw transact(...)`);
      assert.doesNotMatch(src, /["']project\.transact["']/, `${file} must not send project.transact`);
      assert.doesNotMatch(src, /\bNleCommand\b/, `${file} must not import or construct raw NleCommand`);
      assert.doesNotMatch(src, /(?:group|composition)-\$\{crypto\.randomUUID\(\)\}/, `${file} must not mint domain IDs on the frontend`);
    }
  });
});
