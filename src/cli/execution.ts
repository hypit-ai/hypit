import { createReadStream } from "node:fs";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExecutionAuthorizationAttempt, ExecutionAuthorizationStatus, NodeExecutionHostClient } from "@hypit/execution/node";
import type { InvocationObservation, JsonValue, Publication } from "@hypit/execution";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, readJsonInput, writeNewFile, type CliResult } from "./io.js";
import { projectRoot } from "./nle.js";
import { openBrowser, readProof } from "./terminal.js";

export async function authCommand(
  host: NodeExecutionHostClient, action: string, options: { readonly environment?: string; readonly manual?: boolean; readonly noOpen?: boolean },
  signal: AbortSignal,
): Promise<CliResult> {
  const path = `${host.path(await host.selectEnvironment(options.environment, signal))}/auth`;
  if (action !== "login") {
    const status = await host.request<ExecutionAuthorizationStatus>(path, { method: action === "logout" ? "DELETE" : "GET", signal });
    return { value: status, text: status.status };
  }

  const current = await host.request<ExecutionAuthorizationStatus>(path, { signal });
  if (current.status === "connected" || current.status === "needs-refresh") {
    return { value: current, text: current.status };
  }
  if (current.status === "reconnect") await host.request(path, { method: "DELETE", signal });
  let attempt = await host.request<ExecutionAuthorizationAttempt>(path + "/attempt",
    { method: "POST", body: { manual: options.manual === true }, signal });
  const attemptPath = path + `/attempt/${encodeURIComponent(attempt.id)}`;
  const input = new AbortController();
  try {
    process.stderr.write(`Open this URL to authorize HypiHub:\n${attempt.authorizationUrl}\n`);
    if (!options.noOpen) openBrowser(attempt.authorizationUrl);
    let proof = readProof(AbortSignal.any([signal, input.signal])).then(
      value => ({ value }), error => ({ error }));
    while (attempt.state === "pending") {
      const update = await Promise.race([proof, delay(400, undefined, { signal })]);
      if (update !== undefined && "error" in update) throw update.error;
      if (update !== undefined) {
        if (update.value) {
          attempt = await host.request<ExecutionAuthorizationAttempt>(attemptPath,
            { method: "POST", body: { proof: update.value }, signal });
          continue;
        }
        if (options.manual) throw new CliUsageError("Manual authorization requires code#state on stdin.");
        proof = new Promise(() => {});
      }
      attempt = await host.request<ExecutionAuthorizationAttempt>(attemptPath, { signal });
    }
    if (attempt.state === "failed") throw new Error(attempt.error);
    return { value: attempt.connection, text: attempt.connection.status };
  } finally {
    input.abort();
    if (attempt.state === "pending") await host.request(attemptPath, { method: "DELETE", signal: AbortSignal.timeout(2_000) }).catch(() => undefined);
  }
}

async function resourceMap(path: string) {
  const value = await readJsonInput(path);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new CliUsageError("Resource input must be a JSON object.");
  const base = path === "-" ? process.cwd() : dirname(resolve(path));
  return await Promise.all(Object.entries(value).map(async ([name, raw]) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)
      || Object.keys(raw).some(key => !["path", "mediaType", "durationSeconds"].includes(key))
      || typeof raw.path !== "string" || typeof raw.mediaType !== "string" || !raw.mediaType.includes("/")
      || (raw.durationSeconds !== undefined && (typeof raw.durationSeconds !== "number"
        || !Number.isFinite(raw.durationSeconds) || raw.durationSeconds <= 0))) {
      throw new CliUsageError(`Resource ${name} requires a file path and media type, with an optional positive duration.`);
    }
    const file = resolve(base, raw.path);
    const info = await stat(file);
    if (!info.isFile()) throw new CliUsageError(`Resource ${name} must be a regular file.`);
    return { name, file, mediaType: raw.mediaType, size: info.size,
      ...(raw.durationSeconds === undefined ? {} : { durationSeconds: raw.durationSeconds as number }) };
  }));
}

const extensionByMediaType: Readonly<Record<string, string>> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "audio/wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/flac": ".flac",
  "audio/aac": ".aac",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
  "application/json": ".json",
};

function selectPublicationResource(
  publication: Publication,
  outputFilter: string | undefined,
  resourceFilter: string | undefined,
) {
  const candidates: Array<{ readonly output: string; readonly resource: string; readonly mediaType: string; readonly path: string }> = [];
  for (const [outputName, output] of Object.entries(publication.outputs)) {
    if (outputFilter !== undefined && outputName !== outputFilter) continue;
    for (const [resourceName, resource] of Object.entries(output.resources)) {
      if (resourceFilter !== undefined && resourceName !== resourceFilter) continue;
      candidates.push({ output: outputName, resource: resourceName, mediaType: resource.mediaType, path: resource.path });
    }
  }
  if (candidates.length === 0) {
    throw new Error(`Invocation ${publication.address.invocation} published no matching downloadable resource.`);
  }
  if (candidates.length > 1) {
    const choices = candidates.map(c => `--output ${c.output} --resource ${c.resource}`).join(", ");
    throw new Error(`Invocation ${publication.address.invocation} published ${candidates.length} resources; select one with ${choices} (or fetch directly via \`hypit execution resource ${publication.address.invocation}\`).`);
  }
  return candidates[0]!;
}

export async function executionCommand(
  host: NodeExecutionHostClient, action: string, subject: string | undefined,
  options: {
    readonly environment?: string;
    readonly endpoint?: string;
    readonly input?: string;
    readonly resources?: string;
    readonly invocation?: string;
    readonly output?: string;
    readonly resource?: string;
    readonly to?: string;
    readonly adopt?: boolean;
    readonly project?: string;
    readonly name?: string;
    readonly localHost?: LocalHostClient;
    readonly progress: boolean;
  },
  signal: AbortSignal,
): Promise<CliResult> {
  const environment = await host.environment(await host.selectEnvironment(options.environment, signal), signal);
  const lease = environment.connect();
  try {
    const { client } = lease;
    if (action === "doctor") {
      const findings = await environment.doctor!(subject, signal);
      return { value: { environment: environment.projection, findings },
        text: findings.map(({ severity, code, message }) => `${severity} ${code}  ${message}`).join("\n"),
        failed: findings.some(finding => finding.severity === "error") };
    }
    if (action === "capabilities") return { value: await client.capabilities() };
    if (action === "quote" || action === "submit" || action === "run") {
      if (subject === undefined || options.input === undefined) throw new CliUsageError(`execution ${action} requires a Capability and --input.`);
      if (options.input === "-" && options.resources === "-") throw new CliUsageError("Choose a file for either --input or --resources.");
      const request = { capability: subject, input: await readJsonInput(options.input) as JsonValue,
        ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }) };
      const files = options.resources === undefined ? [] : await resourceMap(options.resources);
      if (action === "quote") {
        const inputs = Object.fromEntries(files.map(({ name, mediaType, size, durationSeconds }) =>
          [name, { mediaType, size, ...(durationSeconds === undefined ? {} : { durationSeconds }) }]));
        const result = await client.quote(request, { inputs, signal });
        // The account-billed currency comes first; further currencies are reference conversions.
        const money = (item: { amount: number; currency: string }) => `${item.amount} ${item.currency}`;
        const price = result.kind === "estimate" ? [money(result.cost[0]!)]
          : result.kind === "rates" ? result.rates.slice(0, 1).map(rate => `${money(rate)} per ${rate.per}`) : [];
        const text = [`${result.capability} via ${result.endpoint}`, ...price, ...(result.kind === "unavailable" ? [] : result.notes)].join("\n");
        return { value: result, text, failed: result.kind === "unavailable" };
      }
      const inputs = Object.fromEntries(files.map(({ name, mediaType, size, file }) => [name,
        { mediaType, size, bytes: (async function* () { yield* createReadStream(file, { signal }); })() }]));
      const started = await client.start(request, { inputs, signal,
        ...(options.invocation === undefined ? {} : { invocation: options.invocation }) });
      if (action === "submit") return { value: started };

      // action === "run": thin caller-side orchestration over durable start -> wait -> publication -> optional save/adopt
      const address = started;
      if (options.progress) process.stderr.write(`Invocation ${address.environment}/${address.invocation}\n`);
      let observation: InvocationObservation;
      let previous: string | undefined;
      do {
        const current = await client.get(address);
        if (current === undefined) throw new Error(`Unknown Invocation ${address.invocation}.`);
        observation = current;
        if (["complete", "failed", "cancelled"].includes(observation.phase)) break;
        const progress = observation.progress ?? observation.phase;
        if (options.progress && progress !== previous) process.stderr.write(`${progress}\n`);
        previous = progress;
        await delay(500, undefined, { signal });
      } while (true);
      if (observation.phase !== "complete") {
        const reason = observation.failure ? `${observation.failure.code}: ${observation.failure.message}` : observation.phase;
        return {
          value: { invocation: observation },
          text: `${address.environment}/${address.invocation} · ${reason}`,
          failed: true,
        };
      }
      const publication = await client.publication(address);
      if (publication === undefined) throw new Error(`Publication for ${address.invocation} is unavailable.`);

      const normalizedTo = options.to?.replaceAll("\\", "/").replace(/^\.\//u, "");
      const shouldAdopt = options.adopt === true || (normalizedTo !== undefined && normalizedTo.startsWith("assets/"));
      if (!shouldAdopt && options.to === undefined) {
        return {
          value: { invocation: observation, publication },
          text: `${address.environment}/${address.invocation} · complete (${Object.keys(publication.outputs).join(", ")})`,
        };
      }

      const selected = selectPublicationResource(publication, options.output, options.resource);
      const source = await client.openResource(address, selected.output, selected.resource);
      if (!shouldAdopt) {
        const destination = resolve(options.to!);
        await writeNewFile(destination, source.bytes, signal);
        return {
          value: { invocation: observation, publication, saved: { output: selected.output, resource: selected.resource, path: destination, mediaType: selected.mediaType } },
          text: `${address.environment}/${address.invocation} -> ${destination}`,
        };
      }

      if (options.localHost === undefined) {
        throw new Error(`Invocation ${address.invocation} completed, but adopting into assets/ requires the local ApplicationHost.`);
      }
      const root = options.project === undefined
        ? await projectRoot(process.cwd())
        : await projectRoot(await realpath(resolve(options.project)));
      const registered = await options.localHost.registerProject(root, signal);
      const ext = extname(selected.path) || extensionByMediaType[selected.mediaType] || "";
      const baseName = options.name
        ? `${options.name.replace(/\.[^.]+$/u, "")}${ext}`
        : `${basename(selected.path, extname(selected.path)) || selected.resource}${ext}`;
      const staging = await mkdtemp(join(tmpdir(), "hypit-exec-adopt-"));
      try {
        const tempFile = join(staging, baseName);
        await writeNewFile(tempFile, source.bytes, signal);
        const adopted = await options.localHost.request<{
          readonly reference: { readonly path: string };
          readonly kind?: string;
          readonly entry?: unknown;
        }>(`/api/projects/${encodeURIComponent(registered.id)}/assets/import`, {
          method: "POST",
          body: {
            sourcePath: tempFile,
            ...(normalizedTo === undefined ? {} : { target: normalizedTo }),
            ...(options.name === undefined ? {} : { displayName: options.name }),
          },
          signal,
        });
        return {
          value: { invocation: observation, publication, adopted },
          text: `${address.environment}/${address.invocation} -> ${adopted.reference.path}`,
        };
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (subject === undefined) throw new CliUsageError(`execution ${action} requires an Invocation id.`);
    const address = { environment: client.environment, invocation: subject };
    if (action === "cancel") return { value: await client.cancel(address) };
    if (action === "publication") {
      const publication = await client.publication(address);
      if (publication === undefined) throw new Error("Requested Publication is unavailable.");
      return { value: publication };
    }
    if (action === "resource") {
      if (options.output === undefined || options.resource === undefined || options.to === undefined) {
        throw new CliUsageError("execution resource requires --output, --resource and --to.");
      }
      const destination = resolve(options.to);
      const source = await client.openResource(address, options.output, options.resource);
      await writeNewFile(destination, source.bytes, signal);
      return { value: { path: destination }, text: destination };
    }
    let observation: InvocationObservation;
    let previous: string | undefined;
    do {
      const current = await client.get(address);
      if (current === undefined) throw new Error(`Unknown Invocation ${address.invocation}.`);
      observation = current;
      if (action === "inspect" || ["complete", "failed", "cancelled"].includes(observation.phase)) break;
      const progress = observation.progress ?? observation.phase;
      if (options.progress && progress !== previous) process.stderr.write(progress + "\n");
      previous = progress;
      await delay(500, undefined, { signal });
    } while (true);
    return { value: observation, failed: action === "wait" && observation.phase !== "complete" };
  } finally {
    await lease.close();
    await environment.close();
  }
}
