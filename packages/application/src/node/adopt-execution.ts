import type { ExecutionClient, InvocationAddress, Publication } from "@hypit/execution";
import { isAudiovisualMediaType, mediaFileExtension, normalizeMediaType } from "@hypit/media";
import type { ProjectAssetReference } from "@hypit/media/asset";
import type { ProjectAssetCatalogEntry, ProjectAssetKind } from "@hypit/media/asset/service";
import { HypitError, type ProjectHost } from "@hypit/project";

const invocationUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type AdoptExecutionAssetRequest = {
  readonly invocation: string;
  readonly environment?: string;
  readonly wait?: boolean;
  readonly output?: string;
  readonly resource?: string;
  /** Optional project-relative destination path (`assets/...`) for single-resource adoption, or directory prefix for multi-resource adoption. */
  readonly target?: string;
  readonly displayName?: string;
  readonly folder?: string;
  readonly folderName?: string | null;
  /** Release the Execution Delivery Spool immediately once all selected resources are adopted (default: `true`). */
  readonly release?: boolean;
};

export type AdoptedExecutionAssetItem = {
  readonly output: string;
  readonly resource: string;
  readonly mediaType: string;
  readonly kind: ProjectAssetKind;
  readonly reference: ProjectAssetReference;
  readonly reused: boolean;
  readonly entry?: ProjectAssetCatalogEntry;
};

export type AdoptExecutionAssetResult = {
  readonly address: InvocationAddress;
  readonly capability: string;
  readonly publishedAt: string;
  readonly released: boolean;
  readonly adopted: readonly AdoptedExecutionAssetItem[];
};

type SelectedPublicationResource = {
  readonly output: string;
  readonly resource: string;
  readonly mediaType: string;
};

function safeResourceStem(name: string, extension: string): string {
  const withoutExt = name.toLowerCase().endsWith(`.${extension}`) ? name.slice(0, -(extension.length + 1)) : name;
  const cleaned = withoutExt.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[._-]+|[._-]+$/gu, "");
  const base = cleaned.length > 0 ? cleaned : "output";
  return (/^[A-Za-z]/u.test(base) ? base : `output-${base}`).slice(0, 96);
}

function orderedResourceNames(output: Publication["outputs"][string]): readonly string[] {
  const names = Object.keys(output.resources);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const value = output.value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const key of ["images", "videos", "audios"]) {
      const candidate = (value as Readonly<Record<string, unknown>>)[key];
      if (!Array.isArray(candidate)) continue;
      for (const item of candidate) {
        if (typeof item === "string" && Object.hasOwn(output.resources, item) && !seen.has(item)) {
          seen.add(item);
          ordered.push(item);
        }
      }
    }
  }
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (!seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  }
  return ordered;
}

function selectPublicationResources(
  publication: Publication,
  filterOutput?: string,
  filterResource?: string,
): readonly SelectedPublicationResource[] {
  const outputNames = filterOutput !== undefined
    ? (() => {
        if (!Object.hasOwn(publication.outputs, filterOutput)) {
          throw new HypitError("not-found", "output-not-found", `Publication has no output named ${filterOutput}.`);
        }
        return [filterOutput];
      })()
    : Object.keys(publication.outputs).sort((a, b) => a.localeCompare(b));

  const selected: SelectedPublicationResource[] = [];
  for (const outputName of outputNames) {
    const output = publication.outputs[outputName]!;
    for (const resourceName of orderedResourceNames(output)) {
      if (filterResource !== undefined && resourceName !== filterResource) continue;
      const resource = output.resources[resourceName]!;
      selected.push({
        output: outputName,
        resource: resourceName,
        mediaType: normalizeMediaType(resource.mediaType),
      });
    }
  }

  if (selected.length === 0) {
    throw new HypitError(
      "not-found",
      "resource-not-found",
      filterResource !== undefined
        ? `Publication has no resource named ${filterResource}${filterOutput === undefined ? "" : ` in output ${filterOutput}`}.`
        : "Publication contains no adoptable resources.",
    );
  }
  return selected;
}

function normalizeTargetPrefix(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (cleaned.length === 0) {
    throw new HypitError("invalid-request", "invalid-target", "Adoption target path cannot be empty.");
  }
  const prefixed = cleaned.startsWith("assets/") ? cleaned : `assets/${cleaned}`;
  if (prefixed.split("/").some(segment => segment === "" || segment === "." || segment === "..")) {
    throw new HypitError("invalid-request", "invalid-target", `Adoption target path ${raw} is invalid.`);
  }
  return prefixed;
}

async function resolveExecutionClient(
  project: ProjectHost,
  requestedEnvironment?: string,
): Promise<ExecutionClient> {
  let clients = project.executionClients;
  const pick = () => {
    if (requestedEnvironment !== undefined) {
      return clients.find(entry => entry.environment === requestedEnvironment)?.client;
    }
    return clients.length === 1 ? clients[0]!.client : undefined;
  };
  let selected = pick();
  if (selected === undefined) {
    clients = await project.refreshExecutionClients();
    selected = pick();
  }
  if (selected !== undefined) return selected;
  if (requestedEnvironment !== undefined) {
    throw new HypitError("unavailable", "environment-unavailable", `Execution Environment ${requestedEnvironment} is unavailable.`);
  }
  if (clients.length === 0) {
    throw new HypitError("unavailable", "environment-unavailable", "No Execution Environment is available for this Project.");
  }
  throw new HypitError(
    "invalid-request",
    "environment-required",
    `Multiple Execution Environments are available (${clients.map(c => c.environment).join(", ")}); specify environment.`,
  );
}

/**
 * Cross-owner Adoption seam coordinated by ApplicationHost:
 * streams Publication resources from an Execution Environment into `ProjectAssetService.adoptStream`
 * without scratch files, and immediately releases the Execution Delivery Spool once all resources succeed.
 */
export async function adoptExecutionToProject(
  project: ProjectHost,
  request: AdoptExecutionAssetRequest,
  options: { readonly signal?: AbortSignal } = {},
): Promise<AdoptExecutionAssetResult> {
  const signal = options.signal;
  signal?.throwIfAborted();

  if (typeof project.assets.adoptStream !== "function") {
    throw new HypitError("unavailable", "asset-adoption-unavailable", "This Project Asset Service does not support stream adoption.");
  }

  const invocation = request.invocation.trim();
  if (!invocationUuidPattern.test(invocation)) {
    throw new HypitError("invalid-request", "invalid-invocation", "Invocation id must be a UUID v4.");
  }

  const environment = request.environment?.trim() || undefined;
  const execution = await resolveExecutionClient(project, environment);
  const address: InvocationAddress = { environment: execution.environment, invocation };

  let observation = await execution.get(address);
  if (observation === undefined) {
    throw new HypitError("not-found", "invocation-unavailable", `Invocation ${invocation} was not found in ${execution.environment}.`);
  }

  const isTerminal = (phase: string) => phase === "complete" || phase === "failed" || phase === "cancelled";
  if (!isTerminal(observation.phase)) {
    if (request.wait === true) {
      observation = await execution.wait(address, signal === undefined ? {} : { signal });
    } else {
      throw new HypitError(
        "conflict",
        "invocation-not-ready",
        `Invocation ${invocation} is still in ${observation.phase} phase. Wait for completion or pass wait=true.`,
      );
    }
  }

  if (observation.phase === "failed") {
    throw new HypitError(
      "rejected",
      "invocation-failed",
      observation.failure?.message ?? `Invocation ${invocation} failed.`,
    );
  }
  if (observation.phase === "cancelled") {
    throw new HypitError("conflict", "invocation-cancelled", `Invocation ${invocation} was cancelled.`);
  }
  if (observation.handoff === "released") {
    throw new HypitError("not-found", "publication-released", `Publication for Invocation ${invocation} has already been released.`);
  }
  if (observation.handoff === "expired") {
    throw new HypitError("not-found", "publication-expired", `Publication for Invocation ${invocation} has expired from the Delivery Spool.`);
  }

  const publication = await execution.publication(address);
  if (publication === undefined) {
    throw new HypitError("not-found", "publication-unavailable", `Publication for Invocation ${invocation} is unavailable.`);
  }

  const filterOutput = request.output?.trim() || undefined;
  const filterResource = request.resource?.trim() || undefined;
  const selected = selectPublicationResources(publication, filterOutput, filterResource);

  const normalizedTarget = request.target !== undefined && request.target.trim().length > 0
    ? normalizeTargetPrefix(request.target)
    : undefined;
  if (normalizedTarget !== undefined && selected.length > 1 && normalizedTarget.endsWith(".media.json")) {
    throw new HypitError(
      "invalid-request",
      "invalid-target",
      "Multi-resource adoption requires a directory prefix under assets/, not a single .media.json manifest.",
    );
  }

  const folder = request.folder?.trim() || undefined;
  const folderName = request.folderName;
  const baseDisplayName = request.displayName?.trim() || undefined;

  const usedStems = new Set<string>();
  const adopted: AdoptedExecutionAssetItem[] = [];

  for (const [index, item] of selected.entries()) {
    signal?.throwIfAborted();
    const extension = mediaFileExtension(item.mediaType);
    if (extension === undefined) {
      throw new HypitError(
        "invalid-request",
        "unsupported-media-type",
        `Publication resource ${item.output}/${item.resource} has unsupported media type ${item.mediaType}.`,
      );
    }
    const baseStem = safeResourceStem(item.resource, extension);
    let stem = baseStem;
    for (let suffix = 2; usedStems.has(stem); suffix += 1) stem = `${baseStem}-${suffix}`;
    usedStems.add(stem);

    const isAv = isAudiovisualMediaType(item.mediaType);
    let target: ProjectAssetReference | undefined;
    if (normalizedTarget !== undefined) {
      if (selected.length === 1) {
        if (isAv) {
          if (normalizedTarget.endsWith(".media.json")) {
            target = { path: normalizedTarget };
          } else {
            const leaf = normalizedTarget.slice(normalizedTarget.lastIndexOf("/") + 1).replace(/\.[^.]+$/u, "");
            target = { path: `${normalizedTarget}/${leaf}.media.json` };
          }
        } else {
          target = normalizedTarget.toLowerCase().endsWith(`.${extension}`)
            ? { path: normalizedTarget }
            : { path: `${normalizedTarget}.${extension}` };
        }
      } else {
        target = isAv
          ? { path: `${normalizedTarget}/${stem}/${stem}.media.json` }
          : { path: `${normalizedTarget}/${stem}.${extension}` };
      }
    }

    const displayName = baseDisplayName === undefined
      ? undefined
      : selected.length === 1 ? baseDisplayName : `${baseDisplayName} (${index + 1})`;
    const sourceName = `${stem}.${extension}`;

    const source = await execution.openResource(address, item.output, item.resource);
    try {
      const result = await project.assets.adoptStream({
        bytes: source.bytes,
        mediaType: item.mediaType,
        sourceName,
        ...(target === undefined ? {} : { target }),
        ...(folder === undefined ? {} : { folder }),
        ...(folderName === undefined ? {} : { folderName }),
        ...(displayName === undefined ? {} : { displayName }),
      }, signal === undefined ? {} : { signal });
      const entry = result.catalog.entries.find(candidate => candidate.reference.path === result.reference.path);
      adopted.push({
        output: item.output,
        resource: item.resource,
        mediaType: item.mediaType,
        kind: result.kind,
        reference: result.reference,
        reused: result.reused,
        ...(entry === undefined ? {} : { entry }),
      });
    } finally {
      source.close?.();
    }
  }

  const shouldRelease = request.release !== false;
  const released = shouldRelease ? await execution.release(address).catch(() => false) : false;

  return {
    address,
    capability: publication.capability,
    publishedAt: publication.publishedAt,
    released,
    adopted,
  };
}
