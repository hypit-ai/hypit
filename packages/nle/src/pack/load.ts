import type { PackOffering, PackOfferingKind, PackOfferingMedium, PackProblem } from "@hypit/application";
import {
  createProjectComponentEnvironment,
  createProjectManifest,
  projectTimelineFile,
  type HypitComponentModule,
  type LocalizedText,
  type ProjectComponentDiagnostic,
  type ProjectComponentEnvironment,
  type ProjectComponentOfferingResolution,
} from "@hypit/project";
import { openNodeProjectComponentService } from "@hypit/project/node";
import { collectNleProjectComponents, readNleProject } from "../index.js";
import { createNleStudioComponentBridge, type NleStudioComponentBridge } from "../session/components.js";
import { resolveNleComponentDefinitions } from "../surface/component-definition.js";

export type LoadedPackComponents = {
  /** Offerings of the components that belong to the Pack. */
  readonly offerings: readonly PackOffering[];
  /** Project-relative paths of the asset files that the Offerings and defaults of each component name. */
  readonly assets: Readonly<Record<string, readonly string[]>>;
  readonly problems: readonly PackProblem[];
};

export type StagedPackComponents = {
  /** A project folder with the components of the Pack and those of Hypit that its timeline uses. */
  readonly root: string;
  /** Component ID to its file or folder in the archive. */
  readonly own: ReadonlyMap<string, string>;
  /** Paths of the files in `assets/`, relative to the Pack. */
  readonly files: readonly string[];
  /** The timeline of the Pack as text. */
  readonly timeline?: string;
};

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Compiler errors name the file and the line. Other failures only name the component. */
function compileProblems(diagnostic: ProjectComponentDiagnostic): readonly PackProblem[] {
  const errors = [...diagnostic.message.matchAll(/^(.+?):(\d+):\d+: ERROR: (.+)$/gmu)];
  if (errors.length === 0) return [{ file: diagnostic.path, path: "", message: diagnostic.message }];
  return errors.map(([, file, line, message]) => ({ file: file!, path: `line ${line}`, message: message! }));
}

/** The title in every language it has. A default Offering is named after its component. */
export function componentOfferingTitle(environment: ProjectComponentEnvironment, offering: ProjectComponentOfferingResolution): LocalizedText {
  const module = environment.module(offering.component);
  const key = module?.titleMessage;
  if (offering.synthetic !== true || key === undefined) return offering.title;
  const translated = Object.entries(module?.localization?.messages ?? {})
    .flatMap(([locale, dictionary]) => dictionary[key] === undefined ? [] : [[locale, dictionary[key]] as const]);
  return translated.length === 0 ? offering.title : Object.fromEntries(translated);
}

/** Project-relative paths of the asset files that a component names in its Offerings and as defaults of its fields. */
export function componentAssets(environment: ProjectComponentEnvironment, component: string): readonly string[] {
  const { authoring } = createNleStudioComponentBridge(environment);
  return [...new Set([
    ...environment.offerings(component).flatMap(offering => Object.values(offering.assets ?? {})),
    ...(["component", "operator", "transition"] as const)
      .flatMap(kind => authoring.declaredAssetSlots(kind, component))
      .flatMap(slot => slot.defaultAsset === undefined ? [] : [slot.defaultAsset]),
  ])];
}

type OfferingClassification = {
  readonly kind: PackOfferingKind;
  readonly medium?: PackOfferingMedium;
};

/** What each Offering does, by `<component>#<offering>`. */
function classificationsOf(bridge: NleStudioComponentBridge): ReadonlyMap<string, OfferingClassification> {
  const key = (entry: { readonly component: string; readonly id: string }) => `${entry.component}#${entry.id}`;
  return new Map<string, OfferingClassification>([
    ...bridge.components.map(entry => [key(entry), { kind: "component" as const }] as const),
    ...bridge.processes.map(entry => [
      key(entry),
      { kind: "process" as const, medium: entry.value.medium === "audio" ? "audio" as const : "picture" as const },
    ] as const),
    ...bridge.transitions.map(entry => [key(entry), { kind: "transition" as const }] as const),
  ]);
}

/** What keeps a timeline from opening with the loaded components. Whether it can be read at all is checked elsewhere. */
function timelineProblems(environment: ProjectComponentEnvironment, text: string): readonly PackProblem[] {
  try {
    const project = readNleProject(text);
    // A component that the Pack does not contain is reported with the timeline itself.
    if (collectNleProjectComponents(project).some(name => environment.module(name) === undefined)) return [];
    try {
      resolveNleComponentDefinitions(environment).assertProject(project);
      return [];
    } catch (error) {
      return [{ file: projectTimelineFile, path: "", message: `The timeline does not open. ${messageOf(error)}` }];
    }
  } catch {
    return [];
  }
}

/** Compiles and loads the components of a Pack, which runs their code, and lists what they offer. */
export async function loadStagedPackComponents(input: StagedPackComponents): Promise<LoadedPackComponents> {
  const manifest = createProjectManifest({ name: "Pack" });
  const { own } = input;
  const service = await openNodeProjectComponentService({ root: input.root, manifest, watch: false });
  try {
    const { environment } = service;
    const problems = service.diagnostics().filter(entry => own.has(entry.component)).flatMap(compileProblems);
    const problem = (component: string, message: string) => problems.push({ file: own.get(component)!, path: "", message });
    const loaded = environment.components().filter(name => own.has(name));

    let kinds: ReadonlyMap<string, OfferingClassification>;
    try {
      kinds = classificationsOf(createNleStudioComponentBridge(environment));
    } catch {
      // The bridge stops at the first Offering it refuses. Taking them one at a time finds the others too.
      const alone = (module: HypitComponentModule) =>
        classificationsOf(createNleStudioComponentBridge(createProjectComponentEnvironment(manifest, [module])));
      kinds = new Map(loaded.map(name => environment.module(name)!).flatMap(module => (module.offerings ?? []).flatMap(offering => {
        try {
          return [...alone({ ...module, offerings: [offering] })];
        } catch (error) {
          problem(module.component, messageOf(error));
          return [];
        }
      })));
    }

    const files = new Set(input.files);
    const assets: Record<string, readonly string[]> = {};
    if (problems.length === 0) {
      for (const component of loaded) {
        assets[component] = componentAssets(environment, component);
        for (const path of assets[component]) if (!files.has(path)) problem(component, `The component uses ${path}, which is not in the Pack.`);
      }
      if (input.timeline !== undefined) problems.push(...timelineProblems(environment, input.timeline));
    }

    return {
      offerings: environment.offerings().flatMap((entry): readonly PackOffering[] => {
        const classified = own.has(entry.component) ? kinds.get(`${entry.component}#${entry.id}`) : undefined;
        const cover = (path: string) => `components/${entry.component}/${path}`;
        return classified === undefined ? [] : [{
          component: entry.component,
          offering: entry.id,
          kind: classified.kind,
          ...(classified.medium === undefined ? {} : { medium: classified.medium }),
          title: componentOfferingTitle(environment, entry),
          ...(entry.description === undefined ? {} : { description: entry.description }),
          ...(entry.media?.poster === undefined ? {} : { poster: cover(entry.media.poster) }),
          ...(entry.media?.motion === undefined ? {} : { motion: cover(entry.media.motion) }),
        }];
      }),
      assets,
      problems,
    };
  } finally {
    service.close();
  }
}
