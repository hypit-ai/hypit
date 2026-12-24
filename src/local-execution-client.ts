import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NodeExecutionHostClient } from "@hypit/execution/node";
import { HypitError, type ProjectExecutionClient, type ProjectExecutionDiscovery } from "@hypit/project";
import {
  findLocalServiceEndpoint,
  readLocalServiceEndpoint,
  waitForLocalService,
  type LocalServiceEndpointOptions,
} from "./local-endpoint.js";

function spawnExecutionHost(signal?: AbortSignal): Promise<void> {
  const siblingEntry = fileURLToPath(new URL("./cli.js", import.meta.url));
  const hasSiblingCli = existsSync(siblingEntry);
  const command = hasSiblingCli ? process.execPath : "hypit";
  const args = hasSiblingCli ? [siblingEntry, "execution", "start"] : ["execution", "start"];
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  return new Promise<void>((resolveStarted, rejectStarted) => {
    const onAbort = () => rejectStarted(signal?.reason ?? new Error("Interrupted."));
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      const code = (error as NodeJS.ErrnoException).code;
      if (!hasSiblingCli && code === "ENOENT") {
        rejectStarted(new Error(
          "Hypit Execution Host is not running, and `hypit` was not found on PATH. "
          + "Install Hypit or run `hypit execution start` (or pass --execution-endpoint-file <path>).",
        ));
        return;
      }
      rejectStarted(error);
    });
    child.once("spawn", () => {
      signal?.removeEventListener("abort", onAbort);
      child.unref();
      resolveStarted();
    });
  });
}

export async function connectLocalExecution(
  options: LocalServiceEndpointOptions & { readonly autoStart?: boolean },
  signal?: AbortSignal,
) {
  const found = await findLocalServiceEndpoint("execution", options);
  if (found === undefined) {
    if (options.autoStart === false) {
      throw new HypitError(
        "unavailable",
        "execution-host-not-running",
        "Hypit Execution Host is not running. Run `hypit execution start` before calling read-only tools.",
      );
    }
    if (options.path !== undefined) throw new Error(`No Execution Host is available at ${options.path}.`);
    await spawnExecutionHost(signal);
    await waitForLocalService("execution", options, signal);
  }
  return localExecutionClient(options);
}

export function localExecutionClient(options: LocalServiceEndpointOptions): NodeExecutionHostClient {
  return new NodeExecutionHostClient(async () => {
    const endpoint = await readLocalServiceEndpoint("execution", options);
    if (endpoint === undefined) throw new Error("Execution Host is stopped. Start the selected deployment to reopen its Invocations.");
    return endpoint;
  });
}

/** Discover the selected deployment on demand without starting it from an authoring process. */
export function discoverLocalExecution(options: LocalServiceEndpointOptions): ProjectExecutionDiscovery {
  const host = localExecutionClient(options);
  return async (known, lifetime) => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(1_500)]);
    const clients: ProjectExecutionClient[] = [];
    try {
      const available = (await host.environments(signal)).map(value => value.id);
      for (const id of available) {
        if (known.has(id)) continue;
        const environment = await host.environment(id, signal);
        const lease = environment.connect();
        clients.push({ environment: id, client: lease.client, close: async () => {
          try { await lease.close(); }
          finally { await environment.close(); }
        } });
      }
      return { available, clients };
    } catch {
      await Promise.allSettled(clients.map(client => client.close()));
      lifetime.throwIfAborted();
      return { available: [], clients: [] };
    }
  };
}
