import { assertComponentId, assertOfferingId, assertProjectIdentity, assertProjectManifest } from "./manifest.js";
import { isValidLocaleTag, resolveComponentMessage, resolveLocalizedText } from "./localization.js";
import type {
  HypitComponentContribution,
  HypitComponentModule,
  HypitComponentOffering,
  ProjectManifest,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function kind(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && /^[a-z][a-z0-9.-]{0,191}$/u.test(value), `${label} is invalid.`);
}

function validLocale(value: unknown): value is string {
  return isValidLocaleTag(value);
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

function assertOffering(value: unknown, component: string, index: number): asserts value is HypitComponentOffering {
  assert(value !== null && typeof value === "object" && !Array.isArray(value),
    `Hypit component ${component} offering ${index} must be an object.`);
  const offering = value as Readonly<Record<string, unknown>>;
  const allowed = new Set([
    "id",
    "title",
    "description",
    "parameters",
    "assets",
    "duration",
    "timing",
    "media",
    "synthetic",
  ]);
  assert(Object.keys(offering).every(field => allowed.has(field))
    && Object.hasOwn(offering, "id") && Object.hasOwn(offering, "title"),
  `Hypit component ${component} offering ${index} fields are invalid.`);
  assertOfferingId(offering.id, `Hypit component ${component} offering ${index} id`);
  if (typeof offering.title === "string") {
    assert(offering.title.trim().length > 0, `Hypit component ${component} offering ${offering.id} title must be non-empty.`);
  } else {
    assert(offering.title !== null && typeof offering.title === "object" && !Array.isArray(offering.title),
      `Hypit component ${component} offering ${offering.id} title must be a string or locale map.`);
    const entries = Object.entries(offering.title as Readonly<Record<string, unknown>>);
    assert(entries.length > 0 && entries.every(([, text]) => typeof text === "string" && text.trim().length > 0),
      `Hypit component ${component} offering ${offering.id} localized title entries must be non-empty strings.`);
  }
  if (offering.parameters !== undefined) {
    assert(offering.parameters !== null && typeof offering.parameters === "object" && !Array.isArray(offering.parameters),
      `Hypit component ${component} offering ${offering.id} parameters must be an object.`);
  }
}

function assertComponentModule(value: unknown): asserts value is HypitComponentModule {
  assert(value !== null && typeof value === "object" && !Array.isArray(value),
    "Hypit component module must be an object.");
  const module = value as Readonly<Record<string, unknown>>;
  const allowed = new Set(["component", "title", "titleMessage", "localization", "contributions", "offerings"]);
  assert(Object.keys(module).every(field => allowed.has(field)),
    "Hypit component module fields are invalid.");
  assertComponentId(module.component, "Hypit component module name");
  if (module.title !== undefined) {
    assert(typeof module.title === "string" && module.title.trim().length > 0,
      `Hypit component ${module.component} title must be non-empty text.`);
  }
  if (module.titleMessage !== undefined) {
    assertProjectIdentity(module.titleMessage, `Hypit component ${module.component} title message`);
  }
  if (module.localization !== undefined) assertLocalization(module.localization, `Hypit component ${module.component} localization`);
  assert(Array.isArray(module.contributions), `Hypit component ${module.component} contributions must be an array.`);
  module.contributions.forEach((entry, index) => {
    assert(entry !== null && typeof entry === "object" && !Array.isArray(entry),
      `Hypit component ${module.component} contribution ${index} must be an object.`);
    const contribution = entry as Readonly<Record<string, unknown>>;
    assert(Object.keys(contribution).length === 2 && Object.hasOwn(contribution, "kind")
      && Object.hasOwn(contribution, "value"), `Hypit component ${module.component} contribution ${index} fields are invalid.`);
    kind(contribution.kind, `Hypit component ${module.component} contribution ${index} kind`);
  });
  if (module.offerings !== undefined) {
    assert(Array.isArray(module.offerings), `Hypit component ${module.component} offerings must be an array.`);
    const offeringIds = new Set<string>();
    module.offerings.forEach((entry, index) => {
      assertOffering(entry, module.component as string, index);
      assert(!offeringIds.has(entry.id), `Hypit component ${module.component} repeats offering id ${entry.id}.`);
      offeringIds.add(entry.id);
    });
  }
}

export function defineHypitComponent(value: HypitComponentModule): HypitComponentModule {
  assertComponentModule(value);
  return value;
}

export type ProjectComponentContributionResolution = HypitComponentContribution & {
  readonly component: string;
};

export type ProjectComponentOfferingResolution = HypitComponentOffering & {
  readonly component: string;
};

export class ProjectComponentEnvironment {
  readonly #modules = new Map<string, HypitComponentModule>();
  readonly #contributions: readonly ProjectComponentContributionResolution[];
  readonly #offerings: readonly ProjectComponentOfferingResolution[];

  constructor(
    manifest: ProjectManifest,
    modules: readonly HypitComponentModule[],
  ) {
    assertProjectManifest(manifest);
    const activeModules: HypitComponentModule[] = [];
    for (const module of modules) {
      assertComponentModule(module);
      assert(!this.#modules.has(module.component), `Project Component Environment repeats ${module.component}.`);
      this.#modules.set(module.component, module);
      activeModules.push(module);
    }
    this.#contributions = activeModules.flatMap((module) =>
      module.contributions.map((entry) => ({
        component: module.component,
        kind: entry.kind,
        value: entry.value,
      })));
    this.#offerings = activeModules.flatMap((module) =>
      (module.offerings ?? []).map((offering) => ({ component: module.component, ...offering })));
  }

  components(): readonly string[] {
    return [...this.#modules.keys()];
  }

  module(component: string): HypitComponentModule | undefined {
    return this.#modules.get(component);
  }

  message(component: string, locale: string | undefined, key: string, fallback: string): string {
    return resolveComponentMessage(this.#modules.get(component)?.localization, locale, key, fallback);
  }

  /**
   * Display title of an Offering. An Offering file carries its own localized title; the default
   * Offering synthesized for a component without Offering files is named after that component.
   */
  offeringTitle(
    offering: Pick<ProjectComponentOfferingResolution, "component" | "id" | "title" | "synthetic">,
    locale: string | undefined,
  ): string {
    const literal = resolveLocalizedText(offering.title, locale) || offering.id;
    if (offering.synthetic !== true) return literal;
    const module = this.#modules.get(offering.component);
    if (module?.titleMessage === undefined) return literal;
    return resolveComponentMessage(module.localization, locale, module.titleMessage, literal);
  }

  contributions(kindFilter?: string): readonly ProjectComponentContributionResolution[] {
    if (kindFilter !== undefined) kind(kindFilter, "Project component contribution kind");
    return this.#contributions.filter((entry) => kindFilter === undefined || entry.kind === kindFilter);
  }

  offerings(componentFilter?: string): readonly ProjectComponentOfferingResolution[] {
    if (componentFilter !== undefined) assertComponentId(componentFilter, "Component name");
    return this.#offerings.filter((entry) => componentFilter === undefined || entry.component === componentFilter);
  }

  offering(component: string, id: string): ProjectComponentOfferingResolution | undefined {
    return this.#offerings.find((entry) => entry.component === component && entry.id === id);
  }
}

export function createProjectComponentEnvironment(
  manifest: ProjectManifest,
  modules: readonly HypitComponentModule[],
): ProjectComponentEnvironment {
  return new ProjectComponentEnvironment(manifest, modules);
}
