import { build, transform, type BuildFailure, type Loader, type Plugin } from "esbuild";
import { createHash } from "node:crypto";
import { isBuiltin } from "node:module";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

/*
 * Reads component code with esbuild, which parses and bundles it without running it. Code from other people can
 * therefore be examined before anything of it is loaded. Code that does not parse is left to the compiler to report.
 */

function isBuildFailure(error: unknown): boolean {
  return error instanceof Error && Array.isArray((error as Partial<BuildFailure>).errors)
    && (error as BuildFailure).errors.every(entry => entry.pluginName === "" || entry.location !== null);
}

const loaders: Readonly<Record<string, Loader>> = {
  ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx", ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx",
};

/** Extensions of the files that component code consists of. */
export const componentCodeExtensions: ReadonlySet<string> = new Set(Object.keys(loaders));

const sdkSpecifiers = new Set(["@hypit/sdk", "@hypit/hypit/sdk"]);

export type ComponentImport = {
  /** The importing file, as it was given to the scan. */
  readonly file: string;
  readonly specifier: string;
  /**
   * `sdk` is `@hypit/sdk`, `builtin` a Node.js module, `package` an npm package, `outside` a file that does not
   * belong to the component and `url` code from the network.
   */
  readonly kind: "sdk" | "builtin" | "package" | "outside" | "url";
};

function isInside(directory: string, address: string): boolean {
  const local = relative(directory, address);
  return local !== "" && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`);
}

function importKind(specifier: string): ComponentImport["kind"] {
  if (sdkSpecifiers.has(specifier)) return "sdk";
  if (isBuiltin(specifier)) return "builtin";
  return /^[a-z][a-z0-9+.-]+:/iu.test(specifier) ? "url" : "package";
}

/**
 * Every import in the code of one component that leads out of it. `directory` is the component's own folder, or
 * undefined for a component that is a single file.
 */
export async function readComponentImports(input: {
  /** Real path that `files` are relative to. */
  readonly root: string;
  readonly directory: string | undefined;
  readonly files: readonly string[];
}): Promise<readonly ComponentImport[]> {
  const found = new Map<string, ComponentImport>();
  const names = new Map(input.files.map(file => [resolve(input.root, file), file]));
  await build({
    stdin: { contents: input.files.map((_, index) => `import "hypit-file:${index}";`).join("\n"), resolveDir: input.root },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    jsx: "transform",
    logLevel: "silent",
    tsconfigRaw: "{}",
    // A package.json with `sideEffects: false` would otherwise drop the files from the scan.
    ignoreAnnotations: true,
    plugins: [{
      name: "component-imports",
      setup(plugin) {
        plugin.onResolve({ filter: /.*/ }, args => {
          if (args.path.startsWith("hypit-file:")) {
            return { path: resolve(input.root, input.files[Number(args.path.slice("hypit-file:".length))]!) };
          }
          const record = (kind: ComponentImport["kind"]) => {
            const file = names.get(args.importer) ?? relative(input.root, args.importer).split(sep).join("/");
            found.set(`${file}\0${args.path}`, { file, specifier: args.path, kind });
            return { path: args.path, external: true };
          };
          if (isAbsolute(args.path)) return record("outside");
          if (!/^\.\.?(?:\/|$)/u.test(args.path)) return record(importKind(args.path));
          const target = resolve(args.resolveDir, args.path);
          return input.directory === undefined || !isInside(input.directory, target) ? record("outside") : undefined;
        });
      },
    }],
  }).catch((error: unknown) => {
    if (!isBuildFailure(error)) throw error;
  });
  return [...found.values()];
}

/** Globals and methods of a web page. Components draw in a Worker, which has none of them. */
const pageGlobals = ["document", "window", "getComputedStyle", "HTMLImageElement", "HTMLVideoElement", "HTMLCanvasElement"];
const pageGlobalPrefix = "__hypit_page_";
const pageGlobalUse = new RegExp(`(typeof )?${pageGlobalPrefix}([A-Za-z]+)([.[(])?`, "gu");
const pageMethodUse = /\.(querySelector(?:All)?|getBoundingClientRect)\(/gu;
const packageName = /(?<![A-Za-z0-9._-])@[a-z0-9-]+\.[a-z0-9-]+\/[a-z0-9][a-z0-9._-]*/gu;
const inlineSetup = /\bsetup:\s*`((?:[^`\\]|\\[\s\S])*)`/gu;
const inlinePageUse = /\b(document|window)(?=\.[A-Za-z_$])|\b(getComputedStyle)(?=\()|\b(HTML(?:Image|Video|Canvas)Element)\b/gu;

export type ComponentCodeFacts = {
  /** Web page APIs the code uses, such as `document`. */
  readonly pageApis: readonly string[];
  /** Files named as `defaultAsset` or in `defaultAssets`, relative to `assets/`. Computed names are not found here. */
  readonly defaultAssets: readonly string[];
  /** Components the code names, such as `@hypit.text/text-fine` or `local/caption`. */
  readonly packages: readonly string[];
};

/** Facts about one code file, or undefined when it does not parse. */
export async function readComponentCode(file: string, source: string): Promise<ComponentCodeFacts | undefined> {
  const { code } = await transform(source, {
    loader: loaders[extname(file)] ?? "js",
    define: Object.fromEntries(pageGlobals.map(name => [name, `${pageGlobalPrefix}${name}`])),
    charset: "utf8",
    legalComments: "none",
    logLevel: "silent",
    tsconfigRaw: "{}",
  }).catch((error: unknown) => {
    if (!isBuildFailure(error)) throw error;
    return { code: undefined };
  });
  if (code === undefined) return undefined;
  const pageApis = new Set<string>();
  // esbuild replaces only names that nothing in the file declares, so a variable called `window` is not reported.
  for (const [, guard, name, access] of code.matchAll(pageGlobalUse)) {
    if (guard === undefined && (access !== undefined || name!.startsWith("HTML"))) pageApis.add(name!);
  }
  for (const [, method] of code.matchAll(pageMethodUse)) pageApis.add(method!);
  for (const [, body] of code.matchAll(inlineSetup)) {
    for (const [name] of body!.matchAll(inlinePageUse)) pageApis.add(name);
  }
  const defaultAssets = new Set<string>();
  const literals = (text: string) => [...text.matchAll(/["'`]([^"'`\r\n]+)["'`](?!\s*\+)/gu)].map(match => match[1]!.trim());
  for (const [, value] of code.matchAll(/\bdefaultAsset:\s*(["'`][^"'`\r\n]+["'`](?!\s*\+))/gu)) literals(value!).forEach(path => defaultAssets.add(path));
  for (const [, list] of code.matchAll(/\bdefaultAssets:\s*\[([^\]]*)\]/gu)) literals(list!).forEach(path => defaultAssets.add(path));
  const packages = new Set([
    ...[...code.matchAll(packageName)].map(([name]) => name.replace(/[.-]+$/u, "")),
    ...[...code.matchAll(/(["'`])(local\/[a-z0-9][a-z0-9._-]*)\1/gu)].map(([, , name]) => name!),
  ]);
  return {
    pageApis: [...pageApis],
    defaultAssets: [...defaultAssets].filter(path => !path.includes("${")),
    packages: [...packages],
  };
}

const minified = {
  bundle: true,
  write: false,
  minify: true,
  platform: "neutral",
  format: "esm",
  target: "esnext",
  charset: "utf8",
  legalComments: "none",
  logLevel: "silent",
  tsconfigRaw: "{}",
  // The names only have to be the same for the same code.
  jsxFactory: "h",
  jsxFragment: "Fragment",
} as const;

const externalImports: Plugin = {
  name: "external-imports",
  setup(plugin) {
    plugin.onResolve({ filter: /^[^.]/ }, args => isAbsolute(args.path) || args.kind === "entry-point"
      ? undefined
      : { path: args.path, external: true });
  },
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * SHA-256 of a component's code that stays the same when the component is renamed or moved into another Pack, and
 * when comments, spacing or local names change. Undefined when the code does not bundle.
 */
export async function fingerprintComponent(input: {
  readonly entry: string;
  readonly browserEntry?: string;
  readonly packId: string;
  /** Component names of the Pack, all of which are renamed when it is copied into another one. */
  readonly slugs: readonly string[];
}): Promise<string | undefined> {
  const bundle = async (contents: string): Promise<string> => {
    const { outputFiles } = await build({ ...minified, stdin: { contents, resolveDir: "/" }, plugins: [externalImports] });
    return outputFiles[0]!.text;
  };
  const entries = [input.entry, ...(input.browserEntry === undefined ? [] : [input.browserEntry])];
  try {
    const code = await bundle(entries.map((entry, index) => `export * as part${index} from ${JSON.stringify(entry)};`).join("\n"));
    const slugs = [...input.slugs].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
    const pack = escapeRegExp(input.packId);
    const renamed = code
      .replace(new RegExp(`@${pack}/(?:${slugs})(?![A-Za-z0-9._-])`, "gu"), "@pack/component")
      .replace(new RegExp(`(?<![A-Za-z0-9.-])${pack}(?![A-Za-z0-9-])`, "gu"), "pack");
    // The first pass picks short names in an order that depends on the original ones. After a second one it does not.
    return createHash("sha256").update(await bundle(renamed)).digest("hex");
  } catch (error) {
    if (!isBuildFailure(error)) throw error;
    return undefined;
  }
}
