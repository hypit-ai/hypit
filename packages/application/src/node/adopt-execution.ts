import { selectPublicationResources, type ExecutionClient } from "@hypit/execution";
import { mediaFileExtension, normalizeMediaType } from "@hypit/media";
import type { ProjectAssetReference } from "@hypit/media/asset";
import type { ProjectAssetCatalogEntry, ProjectAssetKind } from "@hypit/media/asset/service";
import { HypitError, type ProjectHost } from "@hypit/project";

const invocationUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type AdoptExecutionAssetRequest = {
  readonly invocation: string;
  readonly wait?: boolean;
  readonly output?: string;
  readonly resource?: string;
  /** Optional project-relative destination path (`assets/...`) for single-resource adoption, or directory prefix for multi-resource adoption. */
  readonly target?: string;
  /** Optional destination subfolder path relative to `assets/` (ignored when `target` is given). */
  readonly folder?: string;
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
  readonly invocation: string;
  readonly capability: string;
  readonly publishedAt: string;
  readonly released: boolean;
  readonly adopted: readonly AdoptedExecutionAssetItem[];
};

function safeResourceStem(name: string, extension: string): string {
  const withoutExt = name.toLowerCase().endsWith(`.${extension}`) ? name.slice(0, -(extension.length + 1)) : name;
  const cleaned = withoutExt.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[._-]+|[._-]+$/gu, "");
  const base = cleaned.length > 0 ? cleaned : "output";
  return (/^[A-Za-z]/u.test(base) ? base : `output-${base}`).slice(0, 96);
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

function resolveExecutionClient(project: ProjectHost): ExecutionClient {
  const execution = project.execution;
  if (execution === undefined) {
    throw new HypitError("unavailable", "execution-unavailable", "Hypit Execution is unavailable for this Project.");
  }
  return execution;
}

/**
 * Cross-owner Adoption seam coordinated by ApplicationHost:
 * streams Publication resources from Hypit Execution into `ProjectAssetService.adoptStream`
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

  const execution = resolveExecutionClient(project);

  let observation = await execution.get(invocation);
  if (observation === undefined) {
    throw new HypitError("not-found", "invocation-unavailable", `Invocation ${invocation} was not found.`);
  }

  const isTerminal = (phase: string) => phase === "complete" || phase === "failed" || phase === "cancelled";
  if (!isTerminal(observation.phase)) {
    if (request.wait === true) {
      observation = await execution.wait(invocation, signal === undefined ? {} : { signal });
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

  const publication = await execution.publication(invocation);
  if (publication === undefined) {
    throw new HypitError("not-found", "publication-unavailable", `Publication for Invocation ${invocation} is unavailable.`);
  }

  const filterOutput = request.output?.trim() || undefined;
  const filterResource = request.resource?.trim() || undefined;
  const selected = selectPublicationResources(publication, {
    ...(filterOutput === undefined ? {} : { output: filterOutput }),
    ...(filterResource === undefined ? {} : { resource: filterResource }),
  }).map(item => ({ ...item, mediaType: normalizeMediaType(item.mediaType) }));

  const normalizedTarget = request.target !== undefined && request.target.trim().length > 0
    ? normalizeTargetPrefix(request.target)
    : undefined;

  const folder = request.folder?.trim() || undefined;

  const usedStems = new Set<string>();
  const adopted: AdoptedExecutionAssetItem[] = [];

  for (const item of selected) {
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

    let target: ProjectAssetReference | undefined;
    if (normalizedTarget !== undefined) {
      if (selected.length === 1) {
        target = normalizedTarget.toLowerCase().endsWith(`.${extension}`)
          ? { path: normalizedTarget }
          : { path: `${normalizedTarget}.${extension}` };
      } else {
        target = { path: `${normalizedTarget}/${stem}.${extension}` };
      }
    }

    const sourceName = `${stem}.${extension}`;

    const source = await execution.openResource(invocation, item.output, item.resource);
    try {
      const result = await project.assets.adoptStream({
        bytes: source.bytes,
        mediaType: item.mediaType,
        sourceName,
        ...(target === undefined ? {} : { target }),
        ...(folder === undefined ? {} : { folder }),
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
  const released = shouldRelease ? await execution.release(invocation).catch(() => false) : false;

  return {
    invocation,
    capability: publication.capability,
    publishedAt: publication.publishedAt,
    released,
    adopted,
  };
}
