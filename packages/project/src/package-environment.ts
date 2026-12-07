import { assertNpmPackageName, assertProjectIdentity, assertProjectManifest, isLocalComponentPackage } from "./manifest.js";
import { assertProjectRelativePath } from "./document-registry.js";
import type {
  HypitPackageCatalogOffering,
  HypitPackageContribution,
  HypitPackageModule,
  ProjectManifest,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function kind(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && /^[a-z][a-z0-9.-]{0,191}$/u.test(value), `${label} is invalid.`);
}

function validLocale(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try { return new Intl.Locale(value).baseName === value; }
  catch { return false; }
}

function assertCatalogPreview(value: unknown, label: string): void {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
  const preview = value as Readonly<Record<string, unknown>>;
  assert(Object.keys(preview).every(key => key === "poster" || key === "motion")
    && Object.hasOwn(preview, "poster") && typeof preview.poster === "string",
  `${label} requires a poster path and allows one motion path.`);
  assertProjectRelativePath(preview.poster, `${label} poster`);
  if (preview.motion !== undefined) {
    assert(typeof preview.motion === "string", `${label} motion must be a path.`);
    assertProjectRelativePath(preview.motion, `${label} motion`);
  }
}

function assertLocalization(value: unknown, label: string): void {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
  const { defaultLocale, messages } = value as Readonly<Record<string, unknown>>;
  assert(Object.keys(value).length === 2 && validLocale(defaultLocale)
    && messages !== null && typeof messages === "object" && !Array.isArray(messages), `${label} fields are invalid.`);
  for (const [locale, dictionary] of Object.entries(messages)) {
    assert(validLocale(locale) && dictionary !== null && typeof dictionary === "object" && !Array.isArray(dictionary),
      `${label} dictionary ${locale} is invalid.`);
    for (const [key, text] of Object.entries(dictionary)) {
      assertProjectIdentity(key, `${label} message key`);
      assert(typeof text === "string" && text.trim().length > 0, `${label} ${locale}#${key} must be nonempty text.`);
    }
  }
}

function assertPackageModule(value: unknown): asserts value is HypitPackageModule {
  assert(value !== null && typeof value === "object" && !Array.isArray(value),
    "Hypit package module must be an object.");
  const module = value as Readonly<Record<string, unknown>>;
  const fields = Object.keys(module);
  assert(fields.every(field => ["package", "contributions", "catalog", "localization"].includes(field)),
    "Hypit package module fields are invalid.");
  assertNpmPackageName(module.package, "Hypit package module package");
  if (module.localization !== undefined) assertLocalization(module.localization, `Hypit package ${module.package} localization`);
  assert(Array.isArray(module.contributions), `Hypit package ${module.package} contributions must be an array.`);
  assert(Array.isArray(module.catalog), `Hypit package ${module.package} catalog must be an array.`);
  module.contributions.forEach((entry, index) => {
    assert(entry !== null && typeof entry === "object" && !Array.isArray(entry),
      `Hypit package ${module.package} contribution ${index} must be an object.`);
    const contribution = entry as Readonly<Record<string, unknown>>;
    assert(Object.keys(contribution).length === 2 && Object.hasOwn(contribution, "kind")
      && Object.hasOwn(contribution, "value"), `Hypit package ${module.package} contribution ${index} fields are invalid.`);
    kind(contribution.kind, `Hypit package ${module.package} contribution ${index} kind`);
  });
  const offeringIds = new Set<string>();
  module.catalog.forEach((entry, index) => {
    assert(entry !== null && typeof entry === "object" && !Array.isArray(entry),
      `Hypit package ${module.package} catalog entry ${index} must be an object.`);
    const offering = entry as Readonly<Record<string, unknown>>;
    assert(Object.keys(offering).every(field => ["id", "kind", "title", "titleMessage", "subcategory", "preview", "value"].includes(field))
      && ["id", "kind", "title", "value"].every((field) =>
      Object.hasOwn(offering, field)), `Hypit package ${module.package} catalog entry ${index} fields are invalid.`);
    assertProjectIdentity(offering.id, `Hypit package ${module.package} catalog entry ${index} id`);
    kind(offering.kind, `Hypit package ${module.package} catalog entry ${index} kind`);
    assert(typeof offering.title === "string" && offering.title.trim().length > 0,
      `Hypit package ${module.package} catalog entry ${index} title must be non-empty text.`);
    if (offering.titleMessage !== undefined) assertProjectIdentity(offering.titleMessage, `Hypit package ${module.package} title message`);
    if (offering.subcategory !== undefined) kind(offering.subcategory, `Hypit package ${module.package} subcategory`);
    if (offering.preview !== undefined) assertCatalogPreview(offering.preview, `Hypit package ${module.package}#${offering.id} preview`);
    assert(!offeringIds.has(offering.id), `Hypit package ${module.package} repeats catalog id ${offering.id}.`);
    offeringIds.add(offering.id);
  });
}

export function defineHypitPackage(value: HypitPackageModule): HypitPackageModule {
  assertPackageModule(value);
  return value;
}

export type ProjectPackageContributionResolution = HypitPackageContribution & {
  readonly package: string;
};

export type ProjectPackageCatalogResolution = HypitPackageCatalogOffering & {
  readonly package: string;
};

export class ProjectPackageEnvironment {
  readonly #modules = new Map<string, HypitPackageModule>();
  readonly #contributions: readonly ProjectPackageContributionResolution[];
  readonly #catalog: readonly ProjectPackageCatalogResolution[];

  constructor(
    manifest: ProjectManifest,
    modules: readonly HypitPackageModule[],
    bundled: readonly HypitPackageModule[] = [],
    localModules: readonly HypitPackageModule[] = [],
  ) {
    assertProjectManifest(manifest);
    const selected = new Map(manifest.packages.map((selection) => [selection.name, selection]));
    const includeStandard = manifest.standardLibrary !== "none";
    const bundledModules: HypitPackageModule[] = [];
    if (includeStandard) {
      for (const module of bundled) {
        assertPackageModule(module);
        if (selected.has(module.package)) continue;
        assert(!this.#modules.has(module.package), `Bundled Standard Library repeats ${module.package}.`);
        this.#modules.set(module.package, module);
        bundledModules.push(module);
      }
    }
    for (const module of modules) {
      assertPackageModule(module);
      assert(selected.has(module.package), `Hypit package ${module.package} is not activated by the Project manifest.`);
      assert(!this.#modules.has(module.package), `Project Package Environment repeats ${module.package}.`);
      this.#modules.set(module.package, module);
    }
    for (const selection of manifest.packages) {
      assert(this.#modules.has(selection.name),
        `Project manifest requires installed package ${selection.name}, but its Hypit module is unavailable.`);
    }
    const activeLocalModules: HypitPackageModule[] = [];
    for (const module of localModules) {
      assertPackageModule(module);
      assert(isLocalComponentPackage(module.package),
        `Local component package ${module.package} must use the local/<id> namespace.`);
      assert(!this.#modules.has(module.package), `Project Package Environment repeats local component ${module.package}.`);
      this.#modules.set(module.package, module);
      activeLocalModules.push(module);
    }
    this.#contributions = [
      ...bundledModules.flatMap((module) =>
        module.contributions.map((entry) => ({
          package: module.package,
          kind: entry.kind,
          value: entry.value,
        }))),
      ...manifest.packages.flatMap((selection) =>
        this.#modules.get(selection.name)!.contributions.map((entry) => ({
          package: selection.name,
          kind: entry.kind,
          value: entry.value,
        }))),
      ...activeLocalModules.flatMap((module) =>
        module.contributions.map((entry) => ({
          package: module.package,
          kind: entry.kind,
          value: entry.value,
        }))),
    ];
    this.#catalog = [
      ...bundledModules.flatMap((module) =>
        module.catalog.map((offering) => ({ package: module.package, ...offering }))),
      ...manifest.packages.flatMap((selection) => {
        const module = this.#modules.get(selection.name)!;
        const offerings = new Map(module.catalog.map((entry) => [entry.id, entry]));
        return selection.catalog.map((id) => {
          const offering = offerings.get(id);
          assert(offering !== undefined,
            `Project manifest selects missing catalog offering ${selection.name}#${id}.`);
          return { package: selection.name, ...offering };
        });
      }),
      ...activeLocalModules.flatMap((module) =>
        module.catalog.map((offering) => ({ package: module.package, ...offering }))),
    ];
  }

  packages(): readonly string[] {
    return [...this.#modules.keys()];
  }

  module(name: string): HypitPackageModule | undefined {
    return this.#modules.get(name);
  }

  message(packageName: string, locale: string | undefined, key: string, fallback: string): string {
    const localization = this.#modules.get(packageName)?.localization;
    if (localization === undefined) return fallback;
    const parts = locale?.split("-") ?? [];
    while (parts.length > 0) {
      const dictionary = localization.messages[parts.join("-")];
      if (dictionary !== undefined && Object.hasOwn(dictionary, key)) return dictionary[key]!;
      parts.pop();
    }
    const dictionary = localization.messages[localization.defaultLocale];
    return dictionary !== undefined && Object.hasOwn(dictionary, key) ? dictionary[key]! : fallback;
  }

  contributions(kindFilter?: string): readonly ProjectPackageContributionResolution[] {
    if (kindFilter !== undefined) kind(kindFilter, "Project package contribution kind");
    return this.#contributions.filter((entry) => kindFilter === undefined || entry.kind === kindFilter);
  }

  catalog(kindFilter?: string): readonly ProjectPackageCatalogResolution[] {
    if (kindFilter !== undefined) kind(kindFilter, "Project package catalog kind");
    return this.#catalog.filter((entry) => kindFilter === undefined || entry.kind === kindFilter);
  }

  offering(packageName: string, id: string): ProjectPackageCatalogResolution | undefined {
    return this.#catalog.find((entry) => entry.package === packageName && entry.id === id);
  }
}

export function createProjectPackageEnvironment(
  manifest: ProjectManifest,
  modules: readonly HypitPackageModule[],
  bundled: readonly HypitPackageModule[] = [],
  localModules: readonly HypitPackageModule[] = [],
): ProjectPackageEnvironment {
  return new ProjectPackageEnvironment(manifest, modules, bundled, localModules);
}
