import { build as esbuild, type Plugin } from "esbuild";
import { watch, type FSWatcher, existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createProjectPackageEnvironment,
  defineHypitPackage,
  isLocalComponentPackage,
  type HypitPackageModule,
  type ProjectComponentChange,
  type ProjectComponentDiagnostic,
  type ProjectComponentListener,
  type ProjectComponentService,
  type ProjectLocalComponentRecord,
  type ProjectManifest,
  type ProjectPackageEnvironment,
} from "../index.js";
import { loadNodeProjectPackages, type BundledNodeHypitPackage, type NodeProjectPackageLocator } from "./packages.js";

const codeExtensions = [".tsx", ".ts", ".mjs", ".js"] as const;
const entryBasenames = ["index.tsx", "index.ts", "index.mjs", "index.js"] as const;
const browserEntryBasenames = ["scene.tsx", "scene.ts", "scene.mjs", "scene.js", "client.tsx", "client.ts", "client.mjs", "client.js"] as const;

export type OpenNodeProjectComponentServiceOptions = {
  readonly root: string;
  readonly manifest: ProjectManifest;
  readonly bundled?: readonly BundledNodeHypitPackage[];
  /** Optional resolver for non-node_modules packages (e.g. Global Library `<data-root>/library/components`). */
  readonly packageLocator?: NodeProjectPackageLocator;
  /** Explicit specifier → absolute file path bridge for `@hypit/sdk` and `@hypit/*` imports inside `<project>/components/`. */
  readonly moduleBridge?: Readonly<Record<string, string>>;
  /** Disable fs.watch when caller only wants explicit `refresh()`. Defaults to true. */
  readonly watch?: boolean;
};

type DeclarativeComponentConfig = {
  readonly kind: "sticker" | "effect-overlay" | "lottie" | "lut-filter";
  readonly title: string;
  readonly file: string;
  readonly role?: "sticker" | "picture";
  readonly subcategory?: string;
  readonly poster?: string;
  readonly motion?: string;
  readonly duration?: number;
  readonly width?: number;
  readonly height?: number;
  readonly blend?: string;
  readonly loop?: boolean;
  readonly amount?: number;
};

function inferMediaType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".gif": return "image/gif";
    case ".svg": return "image/svg+xml";
    case ".json": return "application/json";
    case ".webm": return "video/webm";
    case ".mp4": return "video/mp4";
    default: return "application/octet-stream";
  }
}

function defaultDuration(seconds: number | undefined): { readonly ticks: string; readonly timeBase: { readonly numerator: number; readonly denominator: number } } {
  const value = seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? seconds : 5;
  if (Number.isInteger(value)) return { ticks: String(value), timeBase: { numerator: 1, denominator: 1 } };
  return { ticks: String(Math.round(value * 1000)), timeBase: { numerator: 1, denominator: 1000 } };
}

function escapeHtmlAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildDeclarativeModule(id: string, directory: string, rawConfig: unknown): HypitPackageModule {
  if (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    throw new Error("component.json must be a JSON object.");
  }
  const cfg = rawConfig as Partial<DeclarativeComponentConfig>;
  if (cfg.kind !== "sticker" && cfg.kind !== "effect-overlay" && cfg.kind !== "lottie" && cfg.kind !== "lut-filter") {
    throw new Error(`component.json kind must be "sticker", "effect-overlay", "lottie", or "lut-filter".`);
  }
  if (typeof cfg.title !== "string" || cfg.title.trim().length === 0) {
    throw new Error("component.json title must be a non-empty string.");
  }
  if (typeof cfg.file !== "string" || cfg.file.trim().length === 0 || cfg.file.includes("..") || cfg.file.startsWith("/")) {
    throw new Error("component.json file must be a relative path inside the component directory.");
  }
  if (!existsSync(resolve(directory, cfg.file))) {
    throw new Error(`component.json references missing file ${cfg.file}.`);
  }

  const packageName = `local/${id}`;
  const symbol = { package: packageName, symbol: id };
  const role = cfg.role ?? (cfg.kind === "sticker" ? "sticker" : "picture");
  const width = typeof cfg.width === "number" && Number.isFinite(cfg.width) && cfg.width > 0 ? cfg.width : 512;
  const height = typeof cfg.height === "number" && Number.isFinite(cfg.height) && cfg.height > 0 ? cfg.height : 512;
  const duration = defaultDuration(cfg.duration);
  const mediaType = inferMediaType(cfg.file);
  const preview = cfg.poster !== undefined && existsSync(resolve(directory, cfg.poster))
    ? {
        poster: cfg.poster,
        ...(cfg.motion !== undefined && existsSync(resolve(directory, cfg.motion)) ? { motion: cfg.motion } : {}),
      }
    : (cfg.kind !== "lottie" && cfg.kind !== "lut-filter" && [".png", ".webp", ".jpg", ".jpeg"].includes(extname(cfg.file).toLowerCase())
        ? { poster: cfg.file }
        : undefined);

  if (cfg.kind === "lut-filter") {
    const defaultAmount = typeof cfg.amount === "number" && Number.isFinite(cfg.amount)
      ? Math.max(0, Math.min(1, cfg.amount))
      : 1;
    const readAmount = (raw: Readonly<Record<string, unknown>>) => {
      const value = typeof raw.amount === "number" && Number.isFinite(raw.amount) ? raw.amount : defaultAmount;
      return Math.max(0, Math.min(1, value));
    };
    return {
      package: packageName,
      contributions: [
        {
          kind: "hypit.nle-authoring",
          value: {
            kind: "hypit.nle-authoring",
            package: packageName,
            components: [],
            operators: [{
              operator: symbol,
              editParameters: (operation: unknown, ctx: { readonly parameters: Readonly<Record<string, unknown>> }) => {
                if (operation !== null && typeof operation === "object" && !Array.isArray(operation)) {
                  const op = operation as { field?: unknown; value?: unknown };
                  if (op.field === "amount" && typeof op.value === "number" && Number.isFinite(op.value)) {
                    return { amount: Math.max(0, Math.min(1, op.value / 100)) };
                  }
                }
                return { amount: readAmount(ctx.parameters) };
              },
            }],
          },
        },
        {
          kind: "hypit.nle-inspector-presentation",
          value: {
            kind: "hypit.nle-inspector-presentation",
            package: packageName,
            components: [],
            operators: [{
              operator: symbol,
              title: cfg.title,
              processTiming: false,
              project: ({ parameters }: { readonly parameters: Readonly<Record<string, unknown>> }) => ({
                fields: [{
                  id: "amount",
                  label: "强度",
                  control: "number",
                  value: Math.round(readAmount(parameters) * 100),
                  minimum: 0,
                  maximum: 100,
                  step: 1,
                  unit: "%",
                  slider: {},
                  operation: (value: unknown) => ({ field: "amount", value }),
                }],
              }),
            }],
          },
        },
        {
          kind: "hypit.nle-render",
          value: {
            pictureProcesses: [{
              symbol: id,
              render: (_value: unknown, ctx: { readonly parameters: Readonly<Record<string, unknown>> }) => ({
                rgbTransfer: {
                  lut: { source: "package", path: cfg.file!, amount: readAmount(ctx.parameters) },
                },
              }),
            }],
          },
        },
      ],
      catalog: [{
        id,
        kind: "hypit.nle-adjust",
        title: cfg.title,
        ...(cfg.subcategory === undefined ? {} : { subcategory: cfg.subcategory }),
        ...(preview === undefined ? {} : { preview }),
        value: {
          role: "filter",
          operator: symbol,
          parameters: { amount: defaultAmount },
          duration,
          onItem: { medium: "picture", operator: symbol, parameters: { amount: defaultAmount } },
        },
      }],
    };
  }

  if (cfg.kind === "sticker") {
    const readParams = (raw: Readonly<Record<string, unknown>>) => ({
      flipX: raw.flipX === true,
    });
    return defineHypitPackage({
      package: packageName,
      contributions: [
        {
          kind: "hypit.nle-component-definition",
          value: {
            kind: "hypit.nle-component-definition",
            package: packageName,
            components: [{ component: symbol, role, sourceTime: () => ({ kind: "constant" }) }],
          },
        },
        {
          kind: "hypit.nle-authoring",
          value: {
            kind: "hypit.nle-authoring",
            package: packageName,
            components: [{
              component: symbol,
              editParameters: (operation: unknown, { item }: { readonly item: { readonly parameters: Readonly<Record<string, unknown>> } }) => {
                const current = readParams(item.parameters);
                if (operation !== null && typeof operation === "object" && "flipX" in operation) {
                  return { ...current, flipX: Boolean((operation as { flipX: unknown }).flipX) };
                }
                return current;
              },
            }],
            operators: [],
          },
        },
        {
          kind: "hypit.nle-inspector-presentation",
          value: {
            kind: "hypit.nle-inspector-presentation",
            package: packageName,
            components: [{
              component: symbol,
              title: cfg.title,
              project: ({ item }: { readonly item: { readonly parameters: Readonly<Record<string, unknown>> } }) => {
                const { flipX } = readParams(item.parameters);
                return {
                  fields: [{
                    id: "flipX",
                    label: "水平翻转",
                    control: "boolean",
                    value: flipX,
                    operation: (value: unknown) => ({ flipX: Boolean(value) }),
                  }],
                };
              },
            }],
            operators: [],
          },
        },
        {
          kind: "hypit.nle-render",
          value: {
            components: [{
              symbol: id,
              prepare(input: {
                readonly parameters: Readonly<Record<string, unknown>>;
                readonly resources: { readonly resolvePackageResource?: (path: string, mediaType?: string) => { readonly address: string; readonly mediaType: string } };
              }) {
                const { flipX } = readParams(input.parameters);
                const resolved = input.resources.resolvePackageResource?.(cfg.file!, mediaType)
                  ?? { address: resolve(directory, cfg.file!), mediaType };
                return {
                  region: { x: 0, y: 0, width, height },
                  visual: {
                    html: `<img src="hypit-dependency://sticker_asset" alt="${escapeHtmlAttr(cfg.title!)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;${flipX ? "transform:scaleX(-1);" : ""}">`,
                    dependencies: [{
                      id: "sticker_asset",
                      kind: "data",
                      resource: { address: resolved.address, mediaType: resolved.mediaType },
                    }],
                  },
                };
              },
            }],
          },
        },
      ],
      catalog: [{
        id,
        kind: "hypit.nle-component",
        title: cfg.title,
        ...(cfg.subcategory === undefined ? {} : { subcategory: cfg.subcategory }),
        ...(preview === undefined ? {} : { preview }),
        value: {
          component: symbol,
          duration,
          parameters: { flipX: false },
          layout: (canvas: { readonly width: number; readonly height: number }) => {
            const edge = Math.min(canvas.width, canvas.height) * 0.28;
            return { x: (canvas.width - edge) / 2, y: (canvas.height - edge) / 2, width: edge, height: edge, fit: "contain" };
          },
        },
      }],
    });
  }

  if (cfg.kind === "effect-overlay") {
    const blends = ["screen", "normal", "lighten", "overlay", "multiply"] as const;
    const defaultBlend = typeof cfg.blend === "string" && (blends as readonly string[]).includes(cfg.blend) ? cfg.blend : "screen";
    const readParams = (raw: Readonly<Record<string, unknown>>) => ({
      blend: typeof raw.blend === "string" && (blends as readonly string[]).includes(raw.blend) ? raw.blend : defaultBlend,
      intensity: typeof raw.intensity === "number" && Number.isFinite(raw.intensity) ? Math.max(0, Math.min(1, raw.intensity)) : 1,
    });
    return defineHypitPackage({
      package: packageName,
      contributions: [
        {
          kind: "hypit.nle-component-definition",
          value: {
            kind: "hypit.nle-component-definition",
            package: packageName,
            components: [{ component: symbol, role, sourceTime: () => ({ kind: "constant" }) }],
          },
        },
        {
          kind: "hypit.nle-authoring",
          value: {
            kind: "hypit.nle-authoring",
            package: packageName,
            components: [{
              component: symbol,
              editParameters: (operation: unknown, { item }: { readonly item: { readonly parameters: Readonly<Record<string, unknown>> } }) => {
                const current = readParams(item.parameters);
                if (operation !== null && typeof operation === "object") {
                  const op = operation as Record<string, unknown>;
                  if ("blend" in op) return readParams({ ...current, blend: op.blend });
                  if ("intensity" in op) return readParams({ ...current, intensity: op.intensity });
                }
                return current;
              },
            }],
            operators: [],
          },
        },
        {
          kind: "hypit.nle-inspector-presentation",
          value: {
            kind: "hypit.nle-inspector-presentation",
            package: packageName,
            components: [{
              component: symbol,
              title: cfg.title,
              project: ({ item }: { readonly item: { readonly parameters: Readonly<Record<string, unknown>> } }) => {
                const { blend, intensity } = readParams(item.parameters);
                return {
                  fields: [
                    {
                      id: "intensity", label: "强度", control: "number", value: intensity,
                      minimum: 0, maximum: 1, step: 0.01, slider: {},
                      operation: (value: unknown) => ({ intensity: Number(value) }),
                    },
                    {
                      id: "blend", label: "混合方式", control: "select", value: blend,
                      options: [
                        { value: "screen", label: "滤色" },
                        { value: "normal", label: "正常" },
                        { value: "lighten", label: "变亮" },
                        { value: "overlay", label: "叠加" },
                        { value: "multiply", label: "正片叠底" },
                      ],
                      operation: (value: unknown) => ({ blend: String(value) }),
                    },
                  ],
                };
              },
            }],
            operators: [],
          },
        },
        {
          kind: "hypit.nle-render",
          value: {
            components: [{
              symbol: id,
              prepare(input: {
                readonly parameters: Readonly<Record<string, unknown>>;
                readonly resources: { readonly resolvePackageResource?: (path: string, mediaType?: string) => { readonly address: string; readonly mediaType: string } };
              }) {
                const { blend, intensity } = readParams(input.parameters);
                const resolved = input.resources.resolvePackageResource?.(cfg.file!, mediaType)
                  ?? { address: resolve(directory, cfg.file!), mediaType };
                return {
                  region: { x: 0, y: 0, width, height },
                  visual: {
                    html: `<img src="hypit-dependency://overlay_asset" alt="${escapeHtmlAttr(cfg.title!)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:${intensity};mix-blend-mode:${blend};">`,
                    dependencies: [{
                      id: "overlay_asset",
                      kind: "data",
                      resource: { address: resolved.address, mediaType: resolved.mediaType },
                    }],
                  },
                };
              },
            }],
          },
        },
      ],
      catalog: [{
        id,
        kind: "hypit.nle-component",
        title: cfg.title,
        ...(cfg.subcategory === undefined ? {} : { subcategory: cfg.subcategory }),
        ...(preview === undefined ? {} : { preview }),
        value: {
          component: symbol,
          duration,
          parameters: { blend: defaultBlend, intensity: 1 },
          layout: (canvas: { readonly width: number; readonly height: number }) => ({
            x: 0, y: 0, width: canvas.width, height: canvas.height, fit: "cover",
          }),
        },
      }],
    });
  }

  // kind === "lottie"
  const readLottieParams = (raw: Readonly<Record<string, unknown>>) => ({
    speed: typeof raw.speed === "number" && Number.isFinite(raw.speed) ? Math.max(0.1, Math.min(4, raw.speed)) : 1,
    loop: typeof raw.loop === "boolean" ? raw.loop : (cfg.loop ?? true),
  });
  return defineHypitPackage({
    package: packageName,
    contributions: [
      {
        kind: "hypit.nle-component-definition",
        value: {
          kind: "hypit.nle-component-definition",
          package: packageName,
          components: [{ component: symbol, role, sourceTime: () => ({ kind: "timed" }) }],
        },
      },
      {
        kind: "hypit.nle-authoring",
        value: {
          kind: "hypit.nle-authoring",
          package: packageName,
          components: [{
            component: symbol,
            editParameters: (operation: unknown, { item }: { readonly item: { readonly parameters: Readonly<Record<string, unknown>> } }) => {
              const current = readLottieParams(item.parameters);
              if (operation !== null && typeof operation === "object") {
                const op = operation as Record<string, unknown>;
                if ("speed" in op) return readLottieParams({ ...current, speed: op.speed });
                if ("loop" in op) return readLottieParams({ ...current, loop: op.loop });
              }
              return current;
            },
          }],
          operators: [],
        },
      },
      {
        kind: "hypit.nle-inspector-presentation",
        value: {
          kind: "hypit.nle-inspector-presentation",
          package: packageName,
          components: [{
            component: symbol,
            title: cfg.title,
            project: ({ item }: { readonly item: { readonly parameters: Readonly<Record<string, unknown>> } }) => {
              const { speed, loop } = readLottieParams(item.parameters);
              return {
                fields: [
                  {
                    id: "speed", label: "速度", control: "number", value: speed,
                    minimum: 0.1, maximum: 4, step: 0.1, unit: "x", slider: {},
                    operation: (value: unknown) => ({ speed: Number(value) }),
                  },
                  {
                    id: "loop", label: "循环", control: "boolean", value: loop,
                    operation: (value: unknown) => ({ loop: Boolean(value) }),
                  },
                ],
              };
            },
          }],
          operators: [],
        },
      },
      {
        kind: "hypit.nle-render",
        value: {
          components: [{
            symbol: id,
            prepare(input: {
              readonly parameters: Readonly<Record<string, unknown>>;
              readonly resources: { readonly resolvePackageResource?: (path: string, mediaType?: string) => { readonly address: string; readonly mediaType: string } };
            }) {
              const { speed, loop } = readLottieParams(input.parameters);
              const resolved = input.resources.resolvePackageResource?.(cfg.file!, "application/json")
                ?? { address: resolve(directory, cfg.file!), mediaType: "application/json" };
              return {
                region: { x: 0, y: 0, width, height },
                visual: {
                  html: `<div data-hypit-lottie="hypit-dependency://lottie_data" style="position:absolute;inset:0;width:100%;height:100%;"></div>`,
                  data: { speed, loop, asset: "hypit-dependency://lottie_data" },
                  dependencies: [{
                    id: "lottie_data",
                    kind: "data",
                    resource: { address: resolved.address, mediaType: "application/json" },
                  }],
                },
              };
            },
          }],
        },
      },
    ],
    catalog: [{
      id,
      kind: "hypit.nle-component",
      title: cfg.title,
      ...(cfg.subcategory === undefined ? {} : { subcategory: cfg.subcategory }),
      ...(preview === undefined ? {} : { preview }),
      value: {
        component: symbol,
        duration,
        parameters: { speed: 1, loop: cfg.loop ?? true },
        layout: (canvas: { readonly width: number; readonly height: number }) => {
          const edge = Math.min(canvas.width, canvas.height) * 0.4;
          return { x: (canvas.width - edge) / 2, y: (canvas.height - edge) / 2, width: edge, height: edge, fit: "contain" };
        },
      },
    }],
  });
}

function discoverDefaultModuleBridge(): Record<string, string> {
  const bridge: Record<string, string> = {};
  const here = dirname(fileURLToPath(import.meta.url));
  // Monorepo layout: packages/project/dist/node/components.js -> packages/
  const monorepoPackages = resolve(here, "../../..");
  const candidates: readonly [string, string][] = [
    ["@hypit/sdk", join(monorepoPackages, "nle/dist/sdk/index.js")],
    ["@hypit/nle/sdk", join(monorepoPackages, "nle/dist/sdk/index.js")],
    ["@hypit/nle", join(monorepoPackages, "nle/dist/index.js")],
    ["@hypit/nle/surface", join(monorepoPackages, "nle/dist/surface/index.js")],
    ["@hypit/nle/delivery", join(monorepoPackages, "nle/dist/delivery/index.js")],
    ["@hypit/project", join(monorepoPackages, "project/dist/index.js")],
    ["@hypit/media", join(monorepoPackages, "media/dist/index.js")],
    ["@hypit/temporal/algebra", join(monorepoPackages, "temporal/dist/algebra.js")],
    ["@hypit/picture-program", join(monorepoPackages, "picture-program/dist/index.js")],
    ["@hypit/picture-program/audio", join(monorepoPackages, "picture-program/dist/audio/index.js")],
  ];
  for (const [specifier, filePath] of candidates) {
    if (existsSync(filePath)) bridge[specifier] = filePath;
  }
  // Fallback via cwd package.json resolution when running installed outside monorepo source tree.
  if (bridge["@hypit/sdk"] === undefined) {
    try {
      const req = createRequire(resolve(process.cwd(), "package.json"));
      const resolved = req.resolve("@hypit/nle/sdk");
      bridge["@hypit/sdk"] = resolved;
      bridge["@hypit/nle/sdk"] = resolved;
    } catch {
      // Caller can provide explicit moduleBridge when running packaged.
    }
  }
  return bridge;
}

function createBridgePlugin(bridge: Readonly<Record<string, string>>): Plugin {
  return {
    name: "hypit-sdk-bridge",
    setup(build) {
      build.onResolve({ filter: /^@hypit\// }, args => {
        const target = bridge[args.path];
        if (target === undefined) return undefined;
        return { path: pathToFileURL(target).href, external: true };
      });
    },
  };
}

function extractHypitModule(packageName: string, imported: Readonly<Record<string, unknown>>): HypitPackageModule {
  const candidate = Object.hasOwn(imported, "hypitPackage") ? imported.hypitPackage : imported.default;
  if (candidate !== null && typeof candidate === "object") {
    if ("toHypitPackage" in candidate && typeof candidate.toHypitPackage === "function") {
      const built = (candidate as { toHypitPackage: (pkg: string) => HypitPackageModule }).toHypitPackage(packageName);
      return defineHypitPackage(built);
    }
    if ("package" in candidate && "contributions" in candidate && "catalog" in candidate) {
      const mod = defineHypitPackage(candidate as HypitPackageModule);
      if (mod.package !== packageName) {
        throw new Error(`Local component declared package ${mod.package}, expected ${packageName}.`);
      }
      return mod;
    }
  }
  throw new Error(
    `Local component ${packageName} must default-export defineComponent()/defineProcess()/defineAdjust()/defineTransition()/definePack() or export hypitPackage.`,
  );
}

class NodeProjectComponentServiceImpl implements ProjectComponentService {
  readonly #root: string;
  #manifest: ProjectManifest;
  readonly #bundled: readonly BundledNodeHypitPackage[];
  readonly #packageLocator: NodeProjectPackageLocator | undefined;
  readonly #bridge: Readonly<Record<string, string>>;
  #environment: ProjectPackageEnvironment;
  #generation = 0;
  #diagnostics: readonly ProjectComponentDiagnostic[] = [];
  #localRecords: readonly ProjectLocalComponentRecord[] = [];
  #packageDirectories = new Map<string, string>();
  readonly #listeners = new Set<ProjectComponentListener>();
  #componentsWatcher: FSWatcher | undefined;
  #rootWatcher: FSWatcher | undefined;
  #debounceTimer: ReturnType<typeof setTimeout> | undefined;
  #refreshing: Promise<void> | undefined;
  #closed = false;

  constructor(options: {
    root: string;
    manifest: ProjectManifest;
    bundled: readonly BundledNodeHypitPackage[];
    packageLocator: NodeProjectPackageLocator | undefined;
    bridge: Readonly<Record<string, string>>;
    initialEnvironment: ProjectPackageEnvironment;
    initialDiagnostics: readonly ProjectComponentDiagnostic[];
    initialLocalRecords: readonly ProjectLocalComponentRecord[];
    initialPackageDirectories: Map<string, string>;
    watchEnabled: boolean;
  }) {
    this.#root = options.root;
    this.#manifest = options.manifest;
    this.#bundled = options.bundled;
    this.#packageLocator = options.packageLocator;
    this.#bridge = options.bridge;
    this.#environment = options.initialEnvironment;
    this.#diagnostics = options.initialDiagnostics;
    this.#localRecords = options.initialLocalRecords;
    this.#packageDirectories = options.initialPackageDirectories;
    if (options.watchEnabled) this.#startWatchers();
  }

  get environment(): ProjectPackageEnvironment {
    return this.#environment;
  }

  get generation(): number {
    return this.#generation;
  }

  diagnostics(): readonly ProjectComponentDiagnostic[] {
    return structuredClone(this.#diagnostics);
  }

  localComponents(): readonly ProjectLocalComponentRecord[] {
    return structuredClone(this.#localRecords);
  }

  packageDirectory(packageName: string): string | undefined {
    return this.#packageDirectories.get(packageName);
  }

  subscribe(listener: ProjectComponentListener): () => void {
    if (this.#closed) throw new Error("ProjectComponentService is closed.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async updateManifest(manifest: ProjectManifest): Promise<void> {
    this.#manifest = structuredClone(manifest);
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.#closed) return;
    if (this.#refreshing !== undefined) {
      await this.#refreshing;
      return;
    }
    const run = (async () => {
      const nextGeneration = this.#generation + 1;
      const scanned = await scanAndLoadComponents({
        root: this.#root,
        manifest: this.#manifest,
        bundled: this.#bundled,
        packageLocator: this.#packageLocator,
        bridge: this.#bridge,
        generation: nextGeneration,
      });
      if (this.#closed) return;
      this.#generation = nextGeneration;
      this.#environment = scanned.environment;
      this.#diagnostics = scanned.diagnostics;
      this.#localRecords = scanned.localRecords;
      this.#packageDirectories = scanned.packageDirectories;
      if (this.#componentsWatcher === undefined && existsSync(join(this.#root, "components"))) {
        this.#watchComponentsDirectory();
      }
      const change: ProjectComponentChange = {
        generation: this.#generation,
        environment: this.#environment,
        diagnostics: this.diagnostics(),
      };
      for (const listener of this.#listeners) {
        try { listener(change); } catch { /* Observers cannot veto component updates. */ }
      }
    })();
    this.#refreshing = run;
    try { await run; }
    finally { if (this.#refreshing === run) this.#refreshing = undefined; }
  }

  #startWatchers(): void {
    this.#watchComponentsDirectory();
    try {
      this.#rootWatcher = watch(this.#root, (_event, filename) => {
        if (this.#closed) return;
        if (filename === "components") {
          this.#watchComponentsDirectory();
          this.#scheduleRefresh();
        }
      });
      this.#rootWatcher.on("error", () => { /* Ignore watcher error */ });
    } catch {
      // Root directory watcher is best-effort.
    }
  }

  #watchComponentsDirectory(): void {
    if (this.#componentsWatcher !== undefined || this.#closed) return;
    const dir = join(this.#root, "components");
    if (!existsSync(dir)) return;
    try {
      this.#componentsWatcher = watch(dir, { recursive: true }, () => {
        if (!this.#closed) this.#scheduleRefresh();
      });
      this.#componentsWatcher.on("error", () => {
        this.#componentsWatcher?.close();
        this.#componentsWatcher = undefined;
      });
    } catch {
      // Platforms without recursive fs.watch fall back to explicit refresh().
    }
  }

  #scheduleRefresh(): void {
    if (this.#debounceTimer !== undefined) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      void this.refresh();
    }, 100);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = undefined;
    }
    this.#componentsWatcher?.close();
    this.#componentsWatcher = undefined;
    this.#rootWatcher?.close();
    this.#rootWatcher = undefined;
    this.#listeners.clear();
  }
}

async function compileCodeComponent(options: {
  readonly root: string;
  readonly id: string;
  readonly entryFile: string;
  readonly browserEntryFile?: string;
  readonly bridge: Readonly<Record<string, string>>;
  readonly generation: number;
}): Promise<{ readonly module: HypitPackageModule; readonly clientBundlePath?: string }> {
  const packageName = `local/${options.id}`;
  const cacheDir = join(options.root, ".hypit", "cache", "components", options.id);
  await mkdir(cacheDir, { recursive: true });
  const shimPath = join(options.root, ".hypit", "cache", "components", "_jsx-shim.mjs");
  if (!existsSync(shimPath)) {
    await writeFile(
      shimPath,
      'import { h as __hypit_h, Fragment as __hypit_Fragment } from "@hypit/sdk";\nexport { __hypit_h, __hypit_Fragment };\n',
      "utf8",
    );
  }
  const outFile = join(cacheDir, "entry.mjs");
  const isTsx = options.entryFile.endsWith(".tsx") || options.entryFile.endsWith(".jsx");
  await esbuild({
    entryPoints: [options.entryFile],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
    plugins: [createBridgePlugin(options.bridge)],
    ...(isTsx ? {
      jsx: "transform",
      jsxFactory: "__hypit_h",
      jsxFragment: "__hypit_Fragment",
      inject: [shimPath],
    } : {}),
  });

  let clientBundlePath: string | undefined;
  if (options.browserEntryFile !== undefined) {
    const clientOut = join(cacheDir, "client.mjs");
    await esbuild({
      entryPoints: [options.browserEntryFile],
      outfile: clientOut,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      logLevel: "silent",
      plugins: [createBridgePlugin(options.bridge)],
    });
    clientBundlePath = clientOut;
  }

  const info = statSync(outFile, { bigint: true });
  const url = pathToFileURL(outFile);
  url.searchParams.set("hypit-v", `${info.mtimeNs}-${info.size}-${options.generation}`);
  const imported = await import(url.href) as Readonly<Record<string, unknown>>;
  const mod = extractHypitModule(packageName, imported);
  return {
    module: mod,
    ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
  };
}

async function scanAndLoadComponents(options: {
  readonly root: string;
  readonly manifest: ProjectManifest;
  readonly bundled: readonly BundledNodeHypitPackage[];
  readonly packageLocator: NodeProjectPackageLocator | undefined;
  readonly bridge: Readonly<Record<string, string>>;
  readonly generation: number;
}): Promise<{
  readonly environment: ProjectPackageEnvironment;
  readonly diagnostics: readonly ProjectComponentDiagnostic[];
  readonly localRecords: readonly ProjectLocalComponentRecord[];
  readonly packageDirectories: Map<string, string>;
}> {
  const { modules: selectedModules, directories: selectedDirectories } = await loadNodeProjectPackages(
    options.root,
    options.manifest,
    options.packageLocator,
  );
  const packageDirectories = new Map<string, string>();
  for (const entry of options.bundled) {
    packageDirectories.set(entry.module.package, realpathSync(entry.directory));
  }
  for (const [name, directory] of selectedDirectories.entries()) {
    packageDirectories.set(name, directory);
  }

  const localModules: HypitPackageModule[] = [];
  const diagnostics: ProjectComponentDiagnostic[] = [];
  const localRecords: ProjectLocalComponentRecord[] = [];
  const componentsRoot = join(options.root, "components");
  const rootInfo = await stat(componentsRoot).catch(() => undefined);

  if (rootInfo !== undefined && rootInfo.isDirectory()) {
    const entries = (await readdir(componentsRoot, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const seenIds = new Set<string>();

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      if (entry.isFile()) {
        if (entry.name.endsWith(".d.ts")) continue;
        const ext = extname(entry.name);
        if (!(codeExtensions as readonly string[]).includes(ext)) continue;
        const id = basename(entry.name, ext);
        const packageName = `local/${id}`;
        const relativePath = `components/${entry.name}`;
        if (!isLocalComponentPackage(packageName)) {
          diagnostics.push({ id, package: packageName, path: relativePath, message: `Invalid local component filename ${entry.name}.` });
          continue;
        }
        if (seenIds.has(id)) {
          diagnostics.push({ id, package: packageName, path: relativePath, message: `Duplicate local component id ${id}.` });
          continue;
        }
        seenIds.add(id);
        try {
          const { module } = await compileCodeComponent({
            root: options.root,
            id,
            entryFile: join(componentsRoot, entry.name),
            bridge: options.bridge,
            generation: options.generation,
          });
          localModules.push(module);
          const dir = realpathSync(componentsRoot);
          packageDirectories.set(packageName, dir);
          localRecords.push({ id, package: packageName, path: relativePath, directory: dir, sourceKind: "file" });
        } catch (error) {
          diagnostics.push({
            id,
            package: packageName,
            path: relativePath,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        continue;
      }

      if (entry.isDirectory()) {
        const id = entry.name;
        const packageName = `local/${id}`;
        const dirPath = join(componentsRoot, id);
        const relativePath = `components/${id}`;
        if (!isLocalComponentPackage(packageName)) {
          diagnostics.push({ id, package: packageName, path: relativePath, message: `Invalid local component directory ${id}.` });
          continue;
        }
        if (seenIds.has(id)) {
          diagnostics.push({ id, package: packageName, path: relativePath, message: `Duplicate local component id ${id}.` });
          continue;
        }
        seenIds.add(id);

        const codeEntry = entryBasenames.map(name => join(dirPath, name)).find(candidate => existsSync(candidate));
        const declarativePath = join(dirPath, "component.json");
        try {
          if (codeEntry !== undefined) {
            const browserEntry = browserEntryBasenames.map(name => join(dirPath, name)).find(candidate => existsSync(candidate));
            const { module, clientBundlePath } = await compileCodeComponent({
              root: options.root,
              id,
              entryFile: codeEntry,
              ...(browserEntry === undefined ? {} : { browserEntryFile: browserEntry }),
              bridge: options.bridge,
              generation: options.generation,
            });
            localModules.push(module);
            const dir = realpathSync(dirPath);
            packageDirectories.set(packageName, dir);
            localRecords.push({
              id,
              package: packageName,
              path: relativePath,
              directory: dir,
              sourceKind: "directory",
              ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
            });
          } else if (existsSync(declarativePath)) {
            const parsed: unknown = JSON.parse(await readFile(declarativePath, "utf8"));
            const module = buildDeclarativeModule(id, dirPath, parsed);
            localModules.push(module);
            const dir = realpathSync(dirPath);
            packageDirectories.set(packageName, dir);
            localRecords.push({ id, package: packageName, path: `${relativePath}/component.json`, directory: dir, sourceKind: "declarative" });
          } else {
            diagnostics.push({
              id,
              package: packageName,
              path: relativePath,
              message: `Component directory ${relativePath} requires index.{ts,tsx,js,mjs} or component.json.`,
            });
          }
        } catch (error) {
          diagnostics.push({
            id,
            package: packageName,
            path: relativePath,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  const environment = createProjectPackageEnvironment(
    options.manifest,
    selectedModules,
    options.bundled.map(entry => entry.module),
    localModules,
  );
  return { environment, diagnostics, localRecords, packageDirectories };
}

export type NodeProjectComponentService = ProjectComponentService & {
  updateManifest(manifest: ProjectManifest): Promise<void>;
};

export async function openNodeProjectComponentService(
  options: OpenNodeProjectComponentServiceOptions,
): Promise<NodeProjectComponentService> {
  const root = realpathSync(resolve(options.root));
  const bundled = options.bundled ?? [];
  const bridge = {
    ...discoverDefaultModuleBridge(),
    ...(options.moduleBridge ?? {}),
  };
  const initial = await scanAndLoadComponents({
    root,
    manifest: options.manifest,
    bundled,
    packageLocator: options.packageLocator,
    bridge,
    generation: 0,
  });
  return new NodeProjectComponentServiceImpl({
    root,
    manifest: structuredClone(options.manifest),
    bundled,
    packageLocator: options.packageLocator,
    bridge,
    initialEnvironment: initial.environment,
    initialDiagnostics: initial.diagnostics,
    initialLocalRecords: initial.localRecords,
    initialPackageDirectories: initial.packageDirectories,
    watchEnabled: options.watch !== false,
  });
}
