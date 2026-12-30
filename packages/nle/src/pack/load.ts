import {
  createProjectManifest,
  createProjectPackageEnvironment,
  parsePackPackageName,
  projectTimelineFile,
  type HypitPackageModule,
  type PackLocalizedText,
  type PackOfferingCategory,
  type PackProblem,
  type ProjectComponentDiagnostic,
  type ProjectPackageCatalogResolution,
  type ProjectPackageEnvironment,
} from "@hypit/project";
import { openNodeProjectComponentService } from "@hypit/project/node";
import { readNleProject } from "../index.js";
import {
  createNleStudioPackageBridge,
  extractNleAdoptedPackageDependencies,
  inspectNleTimelinePackages,
  nleOfferingCategories,
  type NleOfferingCategory,
} from "../session/packages.js";

export type PackComponentOffering = NleOfferingCategory & { readonly title: PackLocalizedText };

export type LoadedPackComponents = {
  readonly offerings: readonly PackComponentOffering[];
  /** Files that each component names as a default, relative to `assets/`. */
  readonly defaultAssets: Readonly<Record<string, readonly string[]>>;
  readonly problems: readonly PackProblem[];
};

export type StagedPackComponents = {
  /** A project folder with the components of the Pack under `components/packs/<packId>/`. */
  readonly root: string;
  readonly packId: string;
  /** Files under `assets/` of the Pack, relative to it. */
  readonly assets: readonly string[];
  readonly bundledPackIds: readonly string[];
  /** The timeline of the Pack as text. */
  readonly timeline?: string;
};

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Compiler errors name the file and the line. Other failures only name the component. */
function compileProblems(packId: string, diagnostic: ProjectComponentDiagnostic): readonly PackProblem[] {
  const inPack = (path: string) => path.replaceAll(`components/packs/${packId}/`, "components/");
  const errors = [...diagnostic.message.matchAll(/^(.+?):(\d+):\d+: ERROR: (.+)$/gmu)];
  if (errors.length === 0) return [{ file: inPack(diagnostic.path), path: "", message: inPack(diagnostic.message) }];
  return errors.map(([, file, line, message]) => ({ file: inPack(file!), path: `line ${line}`, message: inPack(message!) }));
}

/** The title in every language the package translates it into. */
export function packageOfferingTitle(environment: ProjectPackageEnvironment, offering: ProjectPackageCatalogResolution): PackLocalizedText {
  const key = offering.titleMessage;
  const messages = environment.module(offering.package)?.localization?.messages;
  const translated = key === undefined || messages === undefined ? [] : Object.entries(messages)
    .flatMap(([locale, dictionary]) => dictionary[key] === undefined ? [] : [[locale, dictionary[key]] as const]);
  return translated.length === 0 ? offering.title : Object.fromEntries(translated);
}

/** What keeps a timeline from opening with the loaded components. Whether it can be read at all is checked elsewhere. */
function timelineProblems(environment: ProjectPackageEnvironment, svmlText: string, allowedDependencyPackIds: ReadonlySet<string>): readonly PackProblem[] {
  try {
    readNleProject(svmlText);
  } catch {
    return [];
  }
  const { missing = [], message } = inspectNleTimelinePackages({ environment, svmlText, allowedDependencyPackIds }) ?? {};
  return [
    // A component that the Pack does not contain is reported with the timeline itself.
    ...missing.filter(entry => environment.module(entry.package) !== undefined)
      .map(entry => `The timeline uses "${entry.symbol}" of ${entry.package}, which that component does not have.`),
    ...(message === undefined ? [] : [`The timeline does not open. ${message}`]),
  ].map(text => ({ file: projectTimelineFile, path: "", message: text }));
}

/** Compiles and loads the components of a Pack, which runs their code, and lists what they offer. */
export async function loadStagedPackComponents(input: StagedPackComponents): Promise<LoadedPackComponents> {
  const { root, packId } = input;
  const manifest = createProjectManifest({ name: packId });
  const allowedDependencyPackIds = new Set(input.bundledPackIds);
  const service = await openNodeProjectComponentService({ root, manifest, watch: false });
  try {
    const { environment } = service;
    const own = (name: string) => parsePackPackageName(name)?.packId === packId;
    const problems = service.diagnostics().filter(entry => own(entry.package)).flatMap(entry => compileProblems(packId, entry));
    const problem = (packageName: string, message: string) =>
      problems.push({ file: `components/${parsePackPackageName(packageName)!.slug}`, path: "", message });

    const categoriesOf = (packages: ProjectPackageEnvironment) =>
      nleOfferingCategories(createNleStudioPackageBridge(packages, { allowedDependencyPackIds })).filter(entry => own(entry.package));
    let categories: readonly NleOfferingCategory[];
    try {
      categories = categoriesOf(environment);
    } catch {
      // The bridge stops at the first Offering it refuses. Taking them one at a time finds the others too.
      const modules = environment.packages().map(name => environment.module(name)!);
      const alone = (module: HypitPackageModule, catalog: HypitPackageModule["catalog"]) => categoriesOf(createProjectPackageEnvironment(
        manifest,
        modules.map(entry => ({ ...entry, catalog: entry === module ? catalog : [] })),
      ));
      categories = modules.filter(module => own(module.package)).flatMap(module => {
        try {
          alone(module, []);
        } catch (error) {
          problem(module.package, messageOf(error));
          return [];
        }
        return module.catalog.flatMap(offering => {
          try {
            return alone(module, [offering]);
          } catch (error) {
            problem(module.package, messageOf(error));
            return [];
          }
        });
      });
    }

    const assets = new Set(input.assets);
    const defaultAssets: Record<string, readonly string[]> = {};
    for (const packageName of environment.packages().filter(own)) {
      const { companionAssets } = extractNleAdoptedPackageDependencies({ environment, packageName, ownerPackId: packId, allowedDependencyPackIds });
      defaultAssets[packageName] = companionAssets;
      for (const path of companionAssets) {
        if (!assets.has(path)) problem(packageName, `Default asset "${path}" is not in assets/.`);
      }
    }

    if (input.timeline !== undefined && problems.length === 0) {
      problems.push(...timelineProblems(environment, input.timeline, allowedDependencyPackIds));
    }

    const titles = new Map(environment.catalog().map(entry => [`${entry.package}#${entry.id}`, packageOfferingTitle(environment, entry)]));
    return {
      offerings: categories.map(entry => ({ ...entry, title: titles.get(`${entry.package}#${entry.offering}`)! })),
      defaultAssets,
      problems,
    };
  } finally {
    service.close();
  }
}
