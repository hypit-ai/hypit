#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runMcpCli } from "./run.js";

export { runMcpCli };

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
