import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyProjectAssetFile } from "@hypit/media";
import {
  assertPackComponentSlug,
  assertRemotePackId,
  createProjectPackageEnvironment,
  packAssetAdoptedPath,
  packComponentPackageName,
  parsePackPackageName,
  projectTimelineFile,
  type ProjectComponentService,
  type ProjectHost,
  type ProjectPackageEnvironment,
} from "@hypit/project";
import { openNodeProjectComponentService } from "@hypit/project/node";
import {
  PackComponentExistsError,
  PackComponentIncompatibleError,
  PackItemMissingError,
  PackNotInstalledError,
  type AdoptedPackAssetEntry,
  type AdoptedPackComponentEntry,
  type AdoptPackItemsInput,
  type AdoptPackItemsResult,
  type PackComponentConflict,
  type ProjectPackageSymbol,
} from "../../packs.js";
import { resolvePackAsset, type LocalInstalledPack } from "./local-store.js";
import { comparePackComponent, copyPackComponentIntoProject } from "./pack-component.js";
import { sha256File } from "./zip.js";

export type ExternalPackComponentReference = {
  readonly packId: string;
  readonly slug: string;
};

export type PackAdoptedPackageInspection = {
  /** Present when an explicit `offering` was requested: `false` means the Offering is missing from the adopted package. */
  readonly offeringFound?: boolean;
  /** Referenced dependency components (`@<packId>/<slug>`) within the same Pack or bundled Packs. */
  readonly dependencyComponents: readonly ExternalPackComponentReference[];
  /** Pack-relative asset paths under `assets/` required by the adopted component or requested Offering. */
  readonly companionAssets: readonly string[];
};

export type PackAdoptedPackageInspector = (input: {
  readonly environment: ProjectPackageEnvironment;
  readonly packageName: string;
  readonly ownerPackId: string;
  readonly allowedDependencyPackIds: ReadonlySet<string>;
  readonly offering?: string;
}) => PackAdoptedPackageInspection;

/** Why a timeline does not open with a set of packages. */
export type ProjectTimelineObstacle = {
  /** What the timeline uses and no package has. */
  readonly missing: readonly ProjectPackageSymbol[];
  /** Set when everything exists, but the timeline does not open for another reason. */
  readonly message?: string;
};

export type ProjectTimelineInspector = (input: {
  readonly environment: ProjectPackageEnvironment;
  readonly svmlText: string;
  readonly allowedDependencyPackIds: ReadonlySet<string>;
}) => ProjectTimelineObstacle | undefined;

/** Product-neutral fallback inspector scanning standard `catalog()` offerings without product-specific contribution strings. */
const defaultAdoptedPackageInspector: PackAdoptedPackageInspector = ({
  environment,
  packageName,
  ownerPackId,
  allowedDependencyPackIds,
  offering,
}) => {
  const catalogEntries = environment.catalog().filter(entry => entry.package === packageName);
  const matchingOfferings = offering === undefined
    ? catalogEntries
    : catalogEntries.filter(entry => entry.id === offering);
  const depOut: ExternalPackComponentReference[] = [];
  const seenDeps = new Set<string>();
  const assetsOut = new Set<string>();

  for (const entry of matchingOfferings) {
    const value = entry.value;
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as {
      readonly component?: { readonly package?: unknown };
      readonly operator?: { readonly package?: unknown };
      readonly assets?: unknown;
    };
    const symbolPkg = typeof record.component?.package === "string"
      ? record.component.package
      : typeof record.operator?.package === "string"
        ? record.operator.package
        : undefined;
    if (symbolPkg !== undefined && symbolPkg !== packageName) {
      const parsed = parsePackPackageName(symbolPkg);
      if (parsed !== undefined && (parsed.packId === ownerPackId || allowedDependencyPackIds.has(parsed.packId))) {
        const key = `${parsed.packId}/${parsed.slug}`;
        if (!seenDeps.has(key)) {
          seenDeps.add(key);
          depOut.push(parsed);
        }
      }
    }
    if (record.assets !== null && typeof record.assets === "object" && !Array.isArray(record.assets)) {
      for (const relPath of Object.values(record.assets as Readonly<Record<string, unknown>>)) {
        if (typeof relPath === "string" && relPath.trim().length > 0) {
          assetsOut.add(relPath.trim());
        }
      }
    }
  }

  return {
    ...(offering === undefined ? {} : { offeringFound: matchingOfferings.length > 0 }),
    dependencyComponents: depOut,
    companionAssets: [...assetsOut],
  };
};

export type PackAdoptionOptions = {
  /** The installed Packs by their ID. */
  readonly installed: () => Promise<ReadonlyMap<string, LocalInstalledPack>>;
  readonly bundledPackIds: ReadonlySet<string>;
  readonly inspectPackage?: PackAdoptedPackageInspector;
  readonly inspectTimeline?: ProjectTimelineInspector;
};

type PlannedComponent = {
  readonly packId: string;
  readonly slug: string;
  readonly package: string;
  /** The component in the Pack. */
  readonly sourcePath: string;
  /** Offerings that were asked for, or undefined for all of them. */
  readonly offerings: ReadonlySet<string> | undefined;
  /** What happens to the project. A copy that stays is `keep`. */
  readonly action: "add" | "replace" | "keep";
};

type PlannedAsset = {
  readonly packId: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly mediaType: string;
  readonly companionOf?: string;
};

const assetKey = (asset: PlannedAsset) => `${asset.packId}/${asset.relPath}`;

type AdoptionRequest = {
  /** Offerings by component, undefined for all of them. */
  readonly components: ReadonlyMap<string, ExternalPackComponentReference & { readonly offerings: ReadonlySet<string> | undefined }>;
  readonly assets: readonly { readonly packId: string; readonly path: string }[];
};

function readRequest(items: AdoptPackItemsInput["items"]): AdoptionRequest {
  const components = new Map<string, ExternalPackComponentReference & { readonly offerings: ReadonlySet<string> | undefined }>();
  const assets = new Map<string, { readonly packId: string; readonly path: string }>();
  for (const item of items) {
    assertRemotePackId(item.packId, "Pack id");
    if (item.kind === "component") {
      assertPackComponentSlug(item.slug, "Pack component slug");
      const offering = item.offering?.trim() || undefined;
      const key = `${item.packId}/${item.slug}`;
      const known = components.get(key);
      const all = offering === undefined || (known !== undefined && known.offerings === undefined);
      components.set(key, { packId: item.packId, slug: item.slug, offerings: all ? undefined : new Set([...(known?.offerings ?? []), offering]) });
    } else {
      const path = item.path.trim();
      if (path.length === 0) throw new Error(`Pack "${item.packId}" asset adoption requires a non-empty path.`);
      assets.set(`${item.packId}/${path}`, { packId: item.packId, path });
    }
  }
  return { components, assets: [...assets.values()] };
}

function findComponent(packs: ReadonlyMap<string, LocalInstalledPack>, { packId, slug }: ExternalPackComponentReference): string {
  const pack = packs.get(packId);
  if (pack === undefined) throw new PackNotInstalledError([packId]);
  const entry = pack.components.find(component => component.slug === slug);
  const sourcePath = entry === undefined ? undefined : join(pack.directory, entry.path);
  if (sourcePath === undefined || !existsSync(sourcePath)) {
    throw new PackItemMissingError({
      packId,
      itemKind: "component",
      target: slug,
      message: entry === undefined
        ? `Local Pack "${packId}" does not contain component "${slug}". Reinstall the Pack cache if corrupted.`
        : `Local Pack "${packId}" component "${slug}" is missing on disk. Reinstall the Pack cache.`,
    });
  }
  return sourcePath;
}

async function findAsset(pack: LocalInstalledPack, path: string): Promise<PlannedAsset> {
  const { absPath, relPath } = resolvePackAsset(pack.directory, path);
  if ((await stat(absPath).catch(() => undefined))?.isFile() !== true) {
    throw new PackItemMissingError({
      packId: pack.id,
      itemKind: "asset",
      target: relPath,
      message: `Local Pack "${pack.id}" does not contain asset "${relPath}". Reinstall the Pack cache if corrupted.`,
    });
  }
  const classified = classifyProjectAssetFile(relPath);
  if (classified === undefined) throw new Error(`Pack "${pack.id}" asset "${relPath}" is not a supported Hypit asset file.`);
  return { packId: pack.id, relPath, absPath, mediaType: classified.mediaType };
}

/** A folder outside the project in which components of Packs are loaded to see what they bring. */
class Rehearsal {
  readonly #project: ProjectHost;
  readonly #components: ProjectComponentService;
  readonly #copied = new Set<string>();
  #root: string | undefined;

  constructor(project: ProjectHost, components: ProjectComponentService) {
    this.#project = project;
    this.#components = components;
  }

  /** The packages the project would have with these components instead of its own copies. */
  async environment(components: readonly PlannedComponent[]): Promise<ProjectPackageEnvironment> {
    const current = this.#components.environment;
    if (components.length === 0) return current;
    const { manifest } = this.#project.boundary;
    const root = this.#root ??= await realpath(await mkdtemp(join(tmpdir(), "hypit-adopt-")));
    for (const { packId, slug, sourcePath, package: name } of components) {
      if (this.#copied.has(name)) continue;
      await copyPackComponentIntoProject({ projectRoot: root, packId, slug, sourcePath });
      this.#copied.add(name);
    }
    const loaded = await openNodeProjectComponentService({ root, manifest, watch: false });
    try {
      const modules = components.map(({ packId, slug, package: name }) => {
        const module = loaded.environment.module(name);
        if (module !== undefined) return module;
        const reason = loaded.diagnostics().find(entry => entry.package === name)?.message ?? "It has no entry.";
        throw new PackItemMissingError({
          packId, itemKind: "component", target: slug, message: `Component "${slug}" of Pack "${packId}" does not load. ${reason}`,
        });
      });
      const replaced = new Set(components.map(entry => entry.package));
      return createProjectPackageEnvironment(manifest, [
        ...current.packages().filter(name => !replaced.has(name)).map(name => current.module(name)!),
        ...modules,
      ]);
    } finally {
      loaded.close();
    }
  }

  async close(): Promise<void> {
    if (this.#root !== undefined) await rm(this.#root, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Copies components and assets of installed Packs into projects. What a component needs, and whether the timeline of
 * the project still opens with it, is found out in another folder first. The project changes only when all of it works.
 */
export function createPackAdoption(options: PackAdoptionOptions): (input: AdoptPackItemsInput) => Promise<AdoptPackItemsResult> {
  const { bundledPackIds, inspectPackage = defaultAdoptedPackageInspector, inspectTimeline } = options;
  const turns = new Map<string, Promise<unknown>>();

  /** Lets one adoption at a time change a project. */
  async function inTurn<Result>(root: string, run: () => Promise<Result>): Promise<Result> {
    const result = (turns.get(root) ?? Promise.resolve()).catch(() => undefined).then(run);
    turns.set(root, result);
    try {
      return await result;
    } finally {
      if (turns.get(root) === result) turns.delete(root);
    }
  }

  async function assertTimelineOpens(root: string, before: ProjectPackageEnvironment, after: ProjectPackageEnvironment, changed: readonly string[]): Promise<void> {
    const address = join(root, projectTimelineFile);
    if (inspectTimeline === undefined || !existsSync(address)) return;
    const svmlText = await readFile(address, "utf8");
    const inspect = (environment: ProjectPackageEnvironment) => inspectTimeline({ environment, svmlText, allowedDependencyPackIds: bundledPackIds });
    const obstacle = inspect(after);
    if (obstacle === undefined) return;
    // What stood in the way before is not a reason to refuse. The components may be what the project was missing.
    const known = inspect(before);
    const was = new Set(known?.missing.map(entry => `${entry.package}#${entry.symbol}`));
    const missing = obstacle.missing.filter(entry => !was.has(`${entry.package}#${entry.symbol}`));
    if (missing.length > 0 || known === undefined) throw new PackComponentIncompatibleError(changed, missing, obstacle.message);
  }

  async function planComponents(
    input: AdoptPackItemsInput,
    requested: AdoptionRequest["components"],
    packs: ReadonlyMap<string, LocalInstalledPack>,
    rehearsal: Rehearsal,
  ): Promise<{ readonly components: readonly PlannedComponent[]; readonly assets: readonly PlannedAsset[] }> {
    const { existing, project } = input;
    const { root } = project.boundary;
    const planned = new Map<string, PlannedComponent>();
    const plan = async (reference: ExternalPackComponentReference, offerings: ReadonlySet<string> | undefined): Promise<PackComponentConflict | undefined> => {
      const { packId, slug } = reference;
      const sourcePath = findComponent(packs, reference);
      const name = packComponentPackageName(packId, slug);
      const state = await comparePackComponent({ projectRoot: root, packId, slug, sourcePath });
      const action = state === "absent" ? "add" : existing === "replace" && state !== "same" ? "replace" : "keep";
      planned.set(name, { packId, slug, package: name, sourcePath, offerings, action });
      return state === "different" && existing === undefined ? { packId, slug, package: name } : undefined;
    };
    const planAll = async (references: Iterable<ExternalPackComponentReference & { readonly offerings?: ReadonlySet<string> | undefined }>) => {
      const conflicts: PackComponentConflict[] = [];
      for (const reference of references) {
        const conflict = await plan(reference, reference.offerings);
        if (conflict !== undefined) conflicts.push(conflict);
      }
      if (conflicts.length > 0) throw new PackComponentExistsError(conflicts);
    };

    await planAll(requested.values());
    const loaded = new Set(project.components!.environment.packages());
    if ([...planned.values()].some(entry => entry.action === "keep" && !loaded.has(entry.package))) await project.components!.refresh();

    const changed = () => [...planned.values()].filter(entry => entry.action !== "keep");
    const inspected = new Set<string>();
    const assets = new Map<string, PlannedAsset>();
    let environment = project.components!.environment;
    for (let waiting = [...planned.values()]; waiting.length > 0; waiting = [...planned.values()].filter(entry => !inspected.has(entry.package))) {
      environment = await rehearsal.environment(changed());
      const needed = new Map<string, ExternalPackComponentReference>();
      for (const entry of waiting) {
        inspected.add(entry.package);
        for (const offering of entry.offerings ?? [undefined]) {
          const inspection = inspectPackage({
            environment,
            packageName: entry.package,
            ownerPackId: entry.packId,
            allowedDependencyPackIds: bundledPackIds,
            ...(offering === undefined ? {} : { offering }),
          });
          if (offering !== undefined && inspection.offeringFound === false) {
            throw new PackItemMissingError({
              packId: entry.packId,
              itemKind: "offering",
              target: `${entry.package}#${offering}`,
              message: entry.action === "keep"
                ? `The copy of "${entry.package}" in the project does not have the Offering "${offering}".`
                : `Local Pack "${entry.packId}" component "${entry.package}" does not export offering "${offering}".`,
            });
          }
          for (const dependency of inspection.dependencyComponents) {
            const name = packComponentPackageName(dependency.packId, dependency.slug);
            // Clips of a bundled component do not belong to this Pack, so the copy that the project has stays.
            if (planned.has(name) || (dependency.packId !== entry.packId && environment.module(name) !== undefined)) continue;
            needed.set(name, dependency);
          }
          for (const path of inspection.companionAssets) {
            const asset = await findAsset(packs.get(entry.packId)!, path).catch(() => undefined);
            if (asset !== undefined && !assets.has(assetKey(asset))) assets.set(assetKey(asset), { ...asset, companionOf: entry.package });
          }
        }
      }
      await planAll(needed.values());
    }
    if (changed().length > 0) {
      await assertTimelineOpens(root, project.components!.environment, environment, changed().map(entry => entry.package));
    }
    return { components: [...planned.values()], assets: [...assets.values()] };
  }

  async function copyComponents(project: ProjectHost, planned: readonly PlannedComponent[]): Promise<readonly AdoptedPackComponentEntry[]> {
    const adopted: AdoptedPackComponentEntry[] = [];
    for (const { packId, slug, sourcePath, action } of planned) {
      adopted.push({ kind: "component", packId, slug, ...await copyPackComponentIntoProject({
        projectRoot: project.boundary.root, packId, slug, sourcePath, replace: action === "replace",
      }) });
    }
    if (adopted.some(entry => !entry.reused)) await project.components!.refresh();
    return adopted;
  }

  async function copyAssets(project: ProjectHost, planned: Iterable<PlannedAsset>, replace: boolean): Promise<readonly AdoptedPackAssetEntry[]> {
    const adopted: AdoptedPackAssetEntry[] = [];
    for (const { packId, relPath, absPath, mediaType, companionOf } of planned) {
      if (typeof project.assets.adoptFile !== "function") {
        throw new Error("Project Asset Service does not support local file adoption on this Host.");
      }
      const targetPath = packAssetAdoptedPath(packId, relPath);
      const copy = join(project.boundary.root, targetPath);
      const { reference, reused } = await project.assets.adoptFile({
        sourcePath: absPath,
        targetPath,
        mediaType,
        refresh: false,
        ...(replace && existsSync(copy) && await sha256File(copy) !== await sha256File(absPath) ? { overwrite: true } : {}),
      });
      adopted.push({
        kind: "asset", packId, relPath, adoptedPath: reference.path, mediaType, reused, ...(companionOf === undefined ? {} : { companionOf }),
      });
    }
    if (adopted.some(entry => !entry.reused)) await project.assets.refresh();
    return adopted;
  }

  async function adoptNow(input: AdoptPackItemsInput, request: AdoptionRequest): Promise<AdoptPackItemsResult> {
    const { project } = input;
    const packs = await options.installed();
    const absent = input.items.map(item => item.packId).filter(packId => !packs.has(packId));
    if (absent.length > 0) throw new PackNotInstalledError(absent);
    const chosen: PlannedAsset[] = [];
    for (const { packId, path } of request.assets) chosen.push(await findAsset(packs.get(packId)!, path));

    const selected = new Map(chosen.map(asset => [assetKey(asset), asset]));
    const copy = async (planned: readonly PlannedComponent[]): Promise<AdoptPackItemsResult> => {
      // Files can be large and are opened first, so they are what fails. The components change only after that.
      const assets = await copyAssets(project, selected.values(), input.existing === "replace");
      return { components: planned.length === 0 ? [] : await copyComponents(project, planned), assets };
    };
    if (request.components.size === 0) return await copy([]);
    if (project.components === undefined) throw new Error("Project Component Service is unavailable on this Host.");
    const rehearsal = new Rehearsal(project, project.components);
    try {
      const planned = await planComponents(input, request.components, packs, rehearsal);
      for (const asset of planned.assets) if (!selected.has(assetKey(asset))) selected.set(assetKey(asset), asset);
      return await copy(planned.components);
    } finally {
      await rehearsal.close();
    }
  }

  return async input => {
    const request = readRequest(input.items);
    return await inTurn(input.project.boundary.root, () => adoptNow(input, request));
  };
}
