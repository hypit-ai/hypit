import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { openNodeExecutionHost, type NodeExecutionDeployment } from "@hypit/execution/node";
import type { OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";
import { findLocalServiceEndpoint, reserveLocalServiceEndpoint, type LocalServiceEndpointOptions } from "./local-endpoint.js";

export { connectLocalExecution, discoverLocalExecution } from "./local-execution-client.js";

export async function startLocalExecution(options: LocalServiceEndpointOptions & {
  readonly port: number;
  readonly dataRoot?: string;
  readonly accountConcurrency?: number;
  readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
}) {
  const deadline = Date.now() + 8_000;
  let reservation;
  do {
    const existing = await findLocalServiceEndpoint("execution", options);
    if (existing !== undefined) {
      if (options.dataRoot !== undefined) throw new Error("Choose a separate --endpoint-file to start another Execution deployment.");
      return { endpoint: existing };
    }
    reservation = await reserveLocalServiceEndpoint("execution", options);
    if (reservation !== undefined) break;
    await delay(randomInt(50, 120));
  } while (Date.now() < deadline);
  if (reservation === undefined) throw new Error("Execution Host startup is busy.");

  let deployment: NodeExecutionDeployment | undefined;
  let server: ReturnType<typeof openNodeExecutionHost> | undefined;
  try {
    const { openLocalHypiHubDeployment } = await import("./execution-hypihub.js");
    const credential = options.oauth === undefined ? undefined
      : (await import("./hypihub-auth-node.js")).openNodeHypiHubOAuthConnection(options.oauth);
    deployment = await openLocalHypiHubDeployment({
      ...(options.dataRoot === undefined ? {} : { dataRoot: options.dataRoot }),
      ...(options.accountConcurrency === undefined ? {} : { accountConcurrency: options.accountConcurrency }),
      ...(credential === undefined ? {} : { credential }),
    });
    server = openNodeExecutionHost({ environments: [deployment], port: options.port, closeDeployments: true });
    const selected = server;
    const { endpoint } = await reservation.publish(await selected.listen());
    return { endpoint, close: async () => {
      try { await selected.close(); }
      finally { await reservation.close(); }
    } };
  } catch (error) {
    try {
      if (server !== undefined) await server.close();
      else {
        deployment?.authorization?.close();
        await deployment?.environment.close();
      }
    } finally { await reservation.close(); }
    throw error;
  }
}
