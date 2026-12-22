#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { hypitRelease } from "../release.js";
import { runHypitMcpServer } from "./server.js";

const usage = `Usage: hypit-mcp [options]

Start the Hypit stdio Model Context Protocol (MCP) server connected directly to ApplicationHost.

Options:
  --profile <full|core>              Tool exposure profile (default: full; env: HYPIT_MCP_PROFILE)
  --tiers <csv>                      Explicit tiers: core,paid,destructive,code (env: HYPIT_MCP_TIERS)
  --endpoint-file <path>             Explicit ApplicationHost endpoint file (env: HYPIT_ENDPOINT_FILE)
  --execution-endpoint-file <path>   Explicit ExecutionHost endpoint file (env: HYPIT_EXECUTION_ENDPOINT_FILE)
  -v, --version                      Print release version
  -h, --help                         Show this help
`;

export async function runMcpCli(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      profile: { type: "string" },
      tiers: { type: "string" },
      "endpoint-file": { type: "string" },
      "execution-endpoint-file": { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.version === true) {
    process.stdout.write(hypitRelease + "\n");
    return;
  }
  if (values.help === true) {
    process.stdout.write(usage);
    return;
  }

  const profile = values.profile ?? process.env.HYPIT_MCP_PROFILE;
  const tiers = values.tiers ?? process.env.HYPIT_MCP_TIERS;
  const endpointFile = values["endpoint-file"] ?? process.env.HYPIT_ENDPOINT_FILE;
  const executionEndpointFile = values["execution-endpoint-file"] ?? process.env.HYPIT_EXECUTION_ENDPOINT_FILE;

  await runHypitMcpServer({
    ...(profile === undefined ? {} : { profile }),
    ...(tiers === undefined ? {} : { tiers }),
    ...(endpointFile === undefined ? {} : { endpoint: { path: resolve(endpointFile) } }),
    ...(executionEndpointFile === undefined ? {} : { executionEndpointFile: resolve(executionEndpointFile) }),
  });
}

function isDirectCliInvocation(argvEntry: string | undefined, selfFile: string): boolean {
  if (argvEntry === undefined) return false;
  const resolvedArgv = resolve(argvEntry);
  if (resolvedArgv === selfFile) return true;
  try {
    if (realpathSync(resolvedArgv) === realpathSync(selfFile)) return true;
  } catch {
    // Fall back to suffix check if argv[1] cannot be stat'd (e.g. virtual loader path).
  }
  return argvEntry.endsWith("/mcp/cli.js")
    || argvEntry.endsWith("\\mcp\\cli.js")
    || argvEntry.endsWith("hypit-mcp")
    || argvEntry.endsWith("hypit-mcp.mjs");
}

// Run when invoked directly as `hypit-mcp`, `dist/mcp/cli.js`, or standalone bundled `hypit-mcp.mjs`.
const selfPath = resolve(fileURLToPath(import.meta.url));
const invokedDirectly = isDirectCliInvocation(process.argv[1], selfPath);

if (invokedDirectly) {
  runMcpCli(process.argv.slice(2)).catch(error => {
    process.stderr.write(`hypit-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
