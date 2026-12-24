#!/usr/bin/env node
/**
 * Spawns the built Hypit MCP stdio server (`dist/mcp/cli.js`), performs real JSON-RPC 2.0
 * `initialize`, `tools/list`, `resources/list`, and `resources/read` calls, verifies MCP tool
 * contract & annotation invariants on every returned tool, and outputs the raw `tools/list` response.
 *
 * Usage:
 *   node scripts/mcp-tools-list.mjs [--profile full|core] [--tiers <csv>] [--entry <file>] [--out <file>]
 */
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const serverEntry = join(repoRoot, "dist", "mcp", "cli.js");

const ALLOWED_FREEFORM_OBJECT_PATHS = new Set([
  "execution_quote:properties.input",
  "execution_submit:properties.input",
  "canvas_edit:properties.operations.items.anyOf[12].properties.value.anyOf[5]",
  "canvas_edit:properties.operations.items.anyOf[11].properties.value.anyOf[5]",
]);

export async function queryLiveMcpServer(options = {}) {
  const entry = options.serverEntry ?? serverEntry;
  const cwd = options.cwd ?? repoRoot;
  const serverArgs = [entry];
  if (options.tiers) {
    serverArgs.push("--tiers", options.tiers);
  } else {
    serverArgs.push("--profile", options.profile ?? "full");
  }
  if (options.endpointFile) {
    serverArgs.push("--endpoint-file", options.endpointFile);
  }

  const child = spawn(process.execPath, serverArgs, {
    cwd,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", chunk => {
    stderr += chunk.toString("utf8");
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();

  rl.on("line", line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter.resolve(msg);
    }
  });

  let nextId = 1;
  const call = (method, params = {}) => new Promise((resolveReq, rejectReq) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      rejectReq(new Error(`Timeout waiting for ${method} (stderr: ${stderr})`));
    }, 15_000);
    pending.set(id, {
      resolve: msg => {
        clearTimeout(timer);
        resolveReq(msg);
      },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  try {
    const protocolVersion = options.protocolVersion ?? "2025-03-26";
    const initResp = await call("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "hypit-mcp-verify", version: "1.0.0" },
    });
    if (initResp.error) throw new Error(`initialize failed: ${JSON.stringify(initResp.error)}`);

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");

    const toolsResp = await call("tools/list", {});
    if (toolsResp.error) throw new Error(`tools/list failed: ${JSON.stringify(toolsResp.error)}`);

    const resourcesResp = await call("resources/list", {});
    if (resourcesResp.error) throw new Error(`resources/list failed: ${JSON.stringify(resourcesResp.error)}`);

    const svmlResp = await call("resources/read", { uri: "hypit://spec/svml" });
    if (svmlResp.error) throw new Error(`resources/read svml failed: ${JSON.stringify(svmlResp.error)}`);

    const sdkResp = await call("resources/read", { uri: "hypit://spec/sdk" });
    if (sdkResp.error) throw new Error(`resources/read sdk failed: ${JSON.stringify(sdkResp.error)}`);

    const toolCalls = [];
    if (Array.isArray(options.callTools)) {
      for (const spec of options.callTools) {
        const resp = await call("tools/call", { name: spec.name, arguments: spec.arguments ?? {} });
        toolCalls.push({ name: spec.name, resp });
      }
    }

    return { initResp, toolsResp, resourcesResp, svmlResp, sdkResp, toolCalls };
  } finally {
    child.stdin.end();
    rl.close();
    await new Promise(done => {
      child.once("exit", done);
      setTimeout(() => {
        child.kill("SIGTERM");
        done();
      }, 2000);
    });
  }
}

function collectNonDestructiveViolations(tool) {
  const violations = [];
  if (tool.name === "asset_adopt") {
    violations.push("asset_adopt releases Delivery Spool outputs and must be destructiveHint=true");
  }
  if (tool.name === "execution_set_default") {
    const req = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
    const modelProp = tool.inputSchema?.properties?.model;
    const nullable = Array.isArray(modelProp?.anyOf) && modelProp.anyOf.some(b => b?.type === "null");
    if (!req.includes("model") || nullable) {
      violations.push("execution_set_default must require non-null model (use execution_clear_default to clear)");
    }
  }
  const items = tool.inputSchema?.properties?.operations?.items;
  const variants = items?.anyOf ? items.anyOf : (items ? [items] : []);
  for (const variant of variants) {
    const kind = variant?.properties?.kind?.const;
    if (typeof kind === "string" && /\.(?:remove|ripple-remove|clear|disconnect|replace)$/u.test(kind)) {
      violations.push(`operation kind "${kind}"`);
    }
    if (kind === "input.set-value") {
      const req = Array.isArray(variant?.required) ? variant.required : [];
      if (!req.includes("value")) {
        violations.push('input.set-value omits required "value" (clear path)');
      }
    }
    const mutBranches = variant?.properties?.mutation?.anyOf;
    if (Array.isArray(mutBranches)) {
      for (const branch of mutBranches) {
        const action = branch?.properties?.action?.const;
        if (action === "remove" || action === "clear" || action === "replace-all") {
          violations.push(`${kind ?? "op"}.mutation="${action}"`);
        }
      }
    }
  }
  return violations;
}

function checkNestedSchemas(tool) {
  const freeform = [];
  const defs = tool.inputSchema.$defs || {};
  function walk(node, path) {
    if (!node || typeof node !== "object") return;
    if (typeof node.$ref === "string") {
      const m = /^#\/\$defs\/(.+)$/u.exec(node.$ref);
      if (!m || !Object.hasOwn(defs, m[1])) {
        throw new Error(`Tool ${tool.name} has broken $ref "${node.$ref}" at ${path}.`);
      }
    }
    if (node.type === "object" && !node.properties && node.additionalProperties === true) {
      const key = `${tool.name}:${path}`;
      freeform.push(key);
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "$defs") {
        for (const [dk, dv] of Object.entries(v)) walk(dv, `$defs.${dk}`);
      } else if (Array.isArray(v)) {
        v.forEach((item, i) => walk(item, `${path}.${k}[${i}]`));
      } else if (v && typeof v === "object") {
        walk(v, path ? `${path}.${k}` : k);
      }
    }
  }
  walk(tool.inputSchema, "");
  return freeform;
}

export function validateToolsListCompliance(toolsResp, effectiveProfile, protocolVersion = "2025-03-26") {
  const tools = toolsResp?.result?.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error("tools/list returned an empty tools array.");
  }
  const seen = new Set();
  const forbiddenNames = new Set(["hypit", "run_cli", "exec", "project_transact", "write_timeline_svml", "project_delete"]);
  const serialized = JSON.stringify(toolsResp);
  if (serialized.includes('"project.transact"')) {
    throw new Error("Compliance violation: tools/list exposes raw project.transact escape hatch.");
  }

  let readOnlyCount = 0;
  let destructiveCount = 0;
  let openWorldCount = 0;
  const freeformPaths = [];

  for (const tool of tools) {
    if (typeof tool.name !== "string" || !/^[a-z][a-z0-9_]*$/u.test(tool.name)) {
      throw new Error(`Invalid tool name: ${JSON.stringify(tool.name)}`);
    }
    if (seen.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
    seen.add(tool.name);
    if (forbiddenNames.has(tool.name)) {
      throw new Error(`Forbidden generic/mixed/escape-hatch tool exposed: ${tool.name}`);
    }
    if (protocolVersion < "2025-06-18" && "title" in tool) {
      throw new Error(`Tool ${tool.name} includes top-level title on protocolVersion=${protocolVersion} (only introduced in 2025-06-18).`);
    }
    if (typeof tool.description !== "string" || tool.description.trim().length < 15) {
      throw new Error(`Tool ${tool.name} has missing or insufficient description.`);
    }
    if (tool.inputSchema?.type !== "object" || tool.inputSchema?.additionalProperties !== false) {
      throw new Error(`Tool ${tool.name} must have closed top-level object inputSchema (type="object", additionalProperties=false).`);
    }
    const ann = tool.annotations;
    for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      if (typeof ann?.[key] !== "boolean") {
        throw new Error(`Tool ${tool.name} missing explicit boolean annotation ${key}.`);
      }
    }
    if (ann.readOnlyHint && ann.destructiveHint) {
      throw new Error(`Tool ${tool.name} cannot be both readOnlyHint=true and destructiveHint=true.`);
    }
    if (ann.readOnlyHint && tool.name === "auth_status" && tool.inputSchema.properties?.startLogin !== undefined) {
      throw new Error("auth_status must remain strictly read-only without startLogin.");
    }
    if (ann.readOnlyHint && tool.name === "host_status" && tool.inputSchema.properties?.checkUpdates !== undefined) {
      throw new Error("host_status must remain strictly local read-only without checkUpdates.");
    }
    if (tool.name === "canvas_invoke") {
      const req = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
      if (!req.includes("ifQuote") || !req.includes("ifRevision")) {
        throw new Error("canvas_invoke must require both ifRevision and ifQuote.");
      }
    }
    if (tool.name === "execution_submit") {
      const req = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
      if (!req.includes("ifBinding")) {
        throw new Error("execution_submit must require ifBinding.");
      }
    }
    if (!ann.destructiveHint) {
      const violations = collectNonDestructiveViolations(tool);
      if (violations.length > 0) {
        throw new Error(`Non-destructive tool ${tool.name} exposes destructive operation(s): ${violations.join(", ")}`);
      }
    }
    for (const fp of checkNestedSchemas(tool)) {
      freeformPaths.push(fp);
      const isAllowed = ALLOWED_FREEFORM_OBJECT_PATHS.has(fp)
        || (fp.startsWith("canvas_edit:") && fp.endsWith(".properties.value.anyOf[5]"));
      if (!isAllowed) {
        throw new Error(`Unexpected open freeform object schema (additionalProperties: true) at ${fp}`);
      }
    }
    if (ann.readOnlyHint) readOnlyCount += 1;
    if (ann.destructiveHint) destructiveCount += 1;
    if (ann.openWorldHint) openWorldCount += 1;
  }

  if (effectiveProfile === "core" && destructiveCount > 0) {
    throw new Error(`Core profile must expose 0 destructive tools, found ${destructiveCount}.`);
  }

  return {
    toolCount: tools.length,
    readOnlyCount,
    destructiveCount,
    openWorldCount,
    freeformObjectCount: freeformPaths.length,
    bytes: Buffer.byteLength(serialized, "utf8"),
  };
}

const isCliEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  const args = process.argv.slice(2);
  let profile = "full";
  let tiers;
  let outPath;
  let entryPath;
  let protocolVersion = "2025-03-26";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") continue;
    if (arg === "--profile") {
      profile = args[++i] ?? "full";
    } else if (arg === "--tiers") {
      tiers = args[++i];
    } else if (arg === "--out") {
      outPath = args[++i];
    } else if (arg === "--entry") {
      entryPath = resolve(args[++i] ?? serverEntry);
    } else if (arg === "--protocol-version") {
      protocolVersion = args[++i] ?? protocolVersion;
    } else {
      throw new Error(`Unknown flag "${arg}".`);
    }
  }
  const { toolsResp, resourcesResp, svmlResp, sdkResp } = await queryLiveMcpServer({
    profile,
    tiers,
    protocolVersion,
    ...(entryPath ? { serverEntry: entryPath, cwd: dirname(entryPath) } : {}),
  });
  const stats = validateToolsListCompliance(toolsResp, tiers ? "custom" : profile, protocolVersion);
  const formatted = JSON.stringify(toolsResp, null, 2) + "\n";
  if (outPath) {
    await writeFile(resolve(outPath), formatted, "utf8");
  } else {
    process.stdout.write(formatted);
  }
  const svmlLen = svmlResp.result.contents[0].text.length;
  const sdkLen = sdkResp.result.contents[0].text.length;
  process.stderr.write(
    `Verified MCP tools/list (${tiers ?? profile}, proto=${protocolVersion}): ${stats.toolCount} tools `
    + `(readOnly=${stats.readOnlyCount}, destructive=${stats.destructiveCount}, openWorld=${stats.openWorldCount}, allowedFreeform=${stats.freeformObjectCount}) · `
    + `${(stats.bytes / 1024).toFixed(1)} KB · `
    + `${resourcesResp.result.resources.length} resources (svml=${svmlLen}B, sdk=${sdkLen}B)\n`,
  );
}
