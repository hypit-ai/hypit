import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { applicationProtocolVersion } from "@hypit/application";
import { inspectChromiumExecutable } from "@hypit/render-local/chromium";
import { inspectLocalMediaToolchain, resolveLocalMediaToolchain } from "@hypit/render-local/media";
import { findLocalServiceEndpoint, localServiceEndpointPath, type LocalServiceEndpointOptions } from "../local-endpoint.js";
import { nodeHypitCacheRoot, nodeHypitDataRoot, nodeHypitDefaultProjectsDir } from "../node-data-root.js";
import { compareReleaseVersions, hostReleaseRelation, hypitRelease } from "../release.js";
import type { CliResult } from "./io.js";

const REQUIRED_NODE_MAJOR = 24;
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

type StorageEntryCheck = {
  readonly name: "dataRoot" | "cacheRoot" | "defaultProjectsDir";
  readonly path: string;
  readonly exists: boolean;
  readonly writable: boolean;
  readonly diagnostic?: string;
};

type DesktopProbe =
  | { readonly installed: true; readonly path: string }
  | { readonly installed: false };

type UpdateCheckResult =
  | {
      readonly status: "checked";
      readonly registry: string;
      readonly current: string;
      readonly latest: string;
      readonly updateAvailable: boolean;
    }
  | {
      readonly status: "not-published";
      readonly registry: string;
      readonly current: string;
    }
  | {
      readonly status: "unavailable";
      readonly registry: string;
      readonly current: string;
      readonly diagnostic: string;
    };

async function checkWritablePath(
  name: StorageEntryCheck["name"],
  targetPath: string,
): Promise<StorageEntryCheck> {
  const canonical = resolve(targetPath);
  let cursor = canonical;
  let exists = false;
  while (true) {
    try {
      const info = await stat(cursor);
      exists = cursor === canonical;
      if (!info.isDirectory()) {
        return {
          name,
          path: canonical,
          exists,
          writable: false,
          diagnostic: `${cursor} is not a directory.`,
        };
      }
      await access(cursor, constants.W_OK);
      return { name, path: canonical, exists, writable: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        const parent = dirname(cursor);
        if (parent === cursor) {
          return {
            name,
            path: canonical,
            exists: false,
            writable: false,
            diagnostic: `No existing parent directory found for ${canonical}.`,
          };
        }
        cursor = parent;
        continue;
      }
      return {
        name,
        path: canonical,
        exists,
        writable: false,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

async function detectDesktopInstallation(platform: NodeJS.Platform): Promise<DesktopProbe> {
  const home = homedir();
  const candidates: string[] = platform === "darwin"
    ? ["/Applications/Hypit.app", join(home, "Applications", "Hypit.app")]
    : platform === "win32"
      ? [
          ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "Programs", "Hypit", "Hypit.exe")] : []),
          join(process.env.ProgramFiles ?? "C:\\Program Files", "Hypit", "Hypit.exe"),
        ]
      : [
          "/usr/bin/hypit-app",
          "/usr/bin/hypit-desktop",
          "/opt/Hypit/hypit-desktop",
          join(home, ".local", "bin", "hypit-desktop"),
        ];
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (platform === "darwin" ? info.isDirectory() : info.isFile()) {
        return { installed: true, path: candidate };
      }
    } catch {
      // Missing or inaccessible candidate; check next.
    }
  }
  return { installed: false };
}

async function checkNpmLatestRelease(signal?: AbortSignal): Promise<UpdateCheckResult> {
  signal?.throwIfAborted();
  const registry = (process.env.npm_config_registry?.trim() || DEFAULT_NPM_REGISTRY).replace(/\/+$/u, "");
  const url = `${registry}/%40hypit%2Fhypit/latest`;
  try {
    const fetchSignal = signal === undefined
      ? AbortSignal.timeout(4_000)
      : AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: fetchSignal,
    });
    if (response.status === 404) {
      return { status: "not-published", registry, current: hypitRelease };
    }
    if (!response.ok) {
      return {
        status: "unavailable",
        registry,
        current: hypitRelease,
        diagnostic: `Registry returned HTTP ${response.status}.`,
      };
    }
    const payload = await response.json() as { readonly version?: unknown };
    const latest = typeof payload.version === "string" ? payload.version.trim() : "";
    if (latest.length === 0) {
      return {
        status: "unavailable",
        registry,
        current: hypitRelease,
        diagnostic: "Registry response did not include a version string.",
      };
    }
    const cmp = compareReleaseVersions(latest, hypitRelease);
    return {
      status: "checked",
      registry,
      current: hypitRelease,
      latest,
      updateAvailable: cmp !== undefined && cmp > 0,
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      status: "unavailable",
      registry,
      current: hypitRelease,
      diagnostic: error instanceof Error ? error.message : String(error),
    };
  }
}

function ffmpegInstallHint(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "Install with `brew install ffmpeg` or set HYPIT_FFMPEG_PATH / HYPIT_FFPROBE_PATH.";
  if (platform === "win32") return "Install with `winget install --id Gyan.FFmpeg -e` or set HYPIT_FFMPEG_PATH / HYPIT_FFPROBE_PATH.";
  return "Install ffmpeg (e.g. `sudo apt install ffmpeg`) or set HYPIT_FFMPEG_PATH / HYPIT_FFPROBE_PATH.";
}

function chromiumInstallHint(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "Install Google Chrome, Chromium, Edge, or Brave, or set HYPIT_CHROME_PATH.";
  if (platform === "win32") return "Install Google Chrome or Microsoft Edge, or set HYPIT_CHROME_PATH.";
  return "Install Chromium/Chrome (e.g. `sudo apt install chromium` or `npx playwright install chromium`) and set HYPIT_CHROME_PATH if needed.";
}

export async function doctorCommand(
  endpoint: LocalServiceEndpointOptions,
  options: { readonly checkUpdates?: boolean; readonly signal?: AbortSignal } = {},
): Promise<CliResult> {
  options.signal?.throwIfAborted();
  const platform = process.platform;
  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split(".", 1)[0]);
  const nodeOk = Number.isInteger(nodeMajor) && nodeMajor >= REQUIRED_NODE_MAJOR;

  const explicitFfmpeg = process.env.HYPIT_FFMPEG_PATH?.trim() || undefined;
  const explicitFfprobe = process.env.HYPIT_FFPROBE_PATH?.trim() || undefined;
  const explicitChrome = process.env.HYPIT_CHROME_PATH?.trim() || undefined;
  const remoteDeployment = process.env.HYPIT_DEPLOYMENT?.trim().toLowerCase() === "remote";
  const managedHost = process.env.HYPIT_HOST_MANAGED === "1" || remoteDeployment;

  const toolchain = resolveLocalMediaToolchain({
    ...(explicitFfmpeg === undefined ? {} : { ffmpegPath: explicitFfmpeg }),
    ...(explicitFfprobe === undefined ? {} : { ffprobePath: explicitFfprobe }),
  });

  const dataRoot = nodeHypitDataRoot();
  const cacheRoot = nodeHypitCacheRoot();
  const defaultProjectsDir = nodeHypitDefaultProjectsDir();
  const endpointFile = localServiceEndpointPath("application", endpoint);

  type ChromiumDoctorResult =
    | { readonly ok: true; readonly path: string; readonly managedHost: boolean }
    | { readonly ok: false; readonly diagnostic: string };

  const chromiumPromise: Promise<ChromiumDoctorResult> = managedHost && explicitChrome === undefined
    ? Promise.resolve({
        ok: true as const,
        path: remoteDeployment ? "remote-browser" : "host-managed",
        managedHost: true,
      })
    : inspectChromiumExecutable(explicitChrome).then(
        (path) => ({ ok: true as const, path, managedHost: false }),
        (error) => ({ ok: false as const, diagnostic: error instanceof Error ? error.message : String(error) }),
      );

  const [mediaInspection, chromiumResult, storageChecks, runningHost, desktop, updates] = await Promise.all([
    inspectLocalMediaToolchain(toolchain),
    chromiumPromise,
    Promise.all([
      checkWritablePath("dataRoot", dataRoot),
      checkWritablePath("cacheRoot", cacheRoot),
      checkWritablePath("defaultProjectsDir", defaultProjectsDir),
    ]),
    findLocalServiceEndpoint("application", endpoint).catch(() => undefined),
    detectDesktopInstallation(platform),
    options.checkUpdates === true ? checkNpmLatestRelease(options.signal) : Promise.resolve(undefined),
  ]);
  options.signal?.throwIfAborted();

  const mediaOk = mediaInspection.state === "ready";
  const chromiumOk = chromiumResult.ok;
  const storageOk = storageChecks.every((entry) => entry.writable);

  const hostProtocol = runningHost === undefined ? undefined : (runningHost.protocolVersion ?? 1);
  const protocolCompatible = hostProtocol === undefined || hostProtocol === applicationProtocolVersion;
  const versionRelation = runningHost === undefined ? undefined : hostReleaseRelation(runningHost.release, hypitRelease);
  const hostMismatch = versionRelation !== undefined && versionRelation !== "match";
  const ok = nodeOk && mediaOk && chromiumOk && storageOk && protocolCompatible;

  const hostInfo = runningHost === undefined
    ? { status: "stopped" as const, endpointFile }
    : {
        status: "running" as const,
        origin: runningHost.origin,
        ...(runningHost.socket === undefined ? {} : { socket: runningHost.socket }),
        release: runningHost.release,
        protocolVersion: hostProtocol,
        protocolCompatible,
        process: runningHost.process,
        versionMismatch: hostMismatch,
        versionRelation,
        endpointFile,
      };

  const value = {
    ok,
    cli: {
      release: hypitRelease,
      protocolVersion: applicationProtocolVersion,
      platform,
      arch: process.arch,
    },
    checks: {
      node: {
        ok: nodeOk,
        version: nodeVersion,
        required: `>=${REQUIRED_NODE_MAJOR}.0.0`,
        executable: process.execPath,
      },
      media: mediaInspection.state === "ready"
        ? {
            ok: true,
            ffmpegPath: toolchain.ffmpegPath,
            ffprobePath: toolchain.ffprobePath,
            ffmpegVersion: mediaInspection.ffmpegVersion,
            ffprobeVersion: mediaInspection.ffprobeVersion,
          }
        : {
            ok: false,
            ffmpegPath: toolchain.ffmpegPath,
            ffprobePath: toolchain.ffprobePath,
            state: mediaInspection.state,
            diagnostic: mediaInspection.diagnostic,
            hint: ffmpegInstallHint(platform),
          },
      chromium: chromiumResult.ok
        ? {
            ok: true,
            path: chromiumResult.path,
            explicit: explicitChrome !== undefined,
            ...(chromiumResult.managedHost ? { managedHost: true } : {}),
          }
        : {
            ok: false,
            ...(explicitChrome === undefined ? {} : { path: explicitChrome }),
            explicit: explicitChrome !== undefined,
            diagnostic: chromiumResult.diagnostic,
            hint: chromiumInstallHint(platform),
          },
      storage: {
        ok: storageOk,
        entries: storageChecks,
      },
    },
    host: hostInfo,
    desktop,
    ...(updates === undefined ? {} : { updates }),
  };

  const hostLine = (() => {
    if (hostInfo.status !== "running") return "INFO host      stopped (starts automatically on demand)";
    const base = `running (release ${hostInfo.release} · protocol v${hostInfo.protocolVersion} · process ${hostInfo.process})`;
    if (!protocolCompatible) {
      const action = versionRelation === "host-newer"
        ? "upgrade CLI (`npm install -g @hypit/hypit@latest`), do not force-stop Host"
        : "update/restart Hypit Desktop or run `hypit host stop`";
      return `FAIL host      ${base} — incompatible with CLI ${hypitRelease} (protocol v${applicationProtocolVersion}); ${action}`;
    }
    if (versionRelation === "host-newer") {
      return `WARN host      ${base} — newer than CLI ${hypitRelease} (protocol compatible; upgrade CLI with \`npm install -g @hypit/hypit@latest\`, do not force-stop Host)`;
    }
    if (versionRelation === "cli-newer") {
      return `WARN host      ${base} — older than CLI ${hypitRelease} (will hand over when idle, or update/restart Hypit Desktop if open)`;
    }
    if (versionRelation === "different") {
      return `WARN host      ${base} — differs from CLI ${hypitRelease} (protocol compatible)`;
    }
    return `INFO host      ${base}`;
  })();

  const lines: string[] = [
    `Hypit ${hypitRelease} (protocol v${applicationProtocolVersion} · ${platform}/${process.arch})`,
    `${nodeOk ? "OK  " : "FAIL"} node      v${nodeVersion} (requires >=${REQUIRED_NODE_MAJOR}.0.0)`,
    mediaInspection.state === "ready"
      ? `OK   media     ${mediaInspection.ffmpegVersion}`
      : `FAIL media     ${mediaInspection.diagnostic}\n               ${ffmpegInstallHint(platform)}`,
    chromiumResult.ok
      ? (chromiumResult.managedHost
          ? `OK   chromium  ${chromiumResult.path}`
          : `OK   chromium  ${chromiumResult.path}`)
      : `FAIL chromium  ${chromiumResult.diagnostic}\n               ${chromiumInstallHint(platform)}`,
    storageOk
      ? `OK   storage   dataRoot=${dataRoot} · cacheRoot=${cacheRoot}`
      : `FAIL storage   ${storageChecks.filter((e) => !e.writable).map((e) => `${e.name}: ${e.diagnostic}`).join("; ")}`,
    hostLine,
    ...(desktop.installed ? [`INFO desktop   ${desktop.path}`] : []),
    ...(updates === undefined ? [] : [
      updates.status === "checked"
        ? (updates.updateAvailable
            ? `WARN updates   @hypit/hypit ${updates.latest} available on ${updates.registry} (installed ${updates.current}; run \`npm install -g @hypit/hypit@latest\`)`
            : `OK   updates   @hypit/hypit ${updates.current} is up to date (${updates.registry})`)
        : updates.status === "not-published"
          ? `INFO updates   @hypit/hypit is not published on ${updates.registry} (installed ${updates.current})`
          : `INFO updates   could not reach ${updates.registry}: ${updates.diagnostic}`,
    ]),
  ];

  return {
    value,
    text: lines.join("\n"),
    failed: !ok,
  };
}
