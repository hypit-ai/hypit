#!/usr/bin/env node
/**
 * Builds and self-verifies a standalone Hypit MCP distribution archive outside the repo
 * (default: /tmp/hypit-mcp-bundle):
 *   - hypit-mcp-<version>.zip
 *       * hypit-mcp.mjs (zero-node_modules standalone Node 24 ESM bundle with embedded spec resources)
 *       * Complete auditable source for the MCP server, Action Catalog, CLI, and security boundaries
 *       * LICENSE, package.json, tsconfig.json, tsconfig.build.json
 *       * SVML.md, components-and-render.md, scripts/mcp-tools-list.mjs
 *       * tools-list.full.json & tools-list.core.json captured live from dist/mcp/cli.js
 *       * README-MCP.md
 *   - tools-list.full.json (standalone copy alongside archive)
 *   - tools-list.core.json (standalone copy alongside archive)
 *
 * After creating the ZIP, extracts it into a completely empty directory (zero node_modules) and
 * verifies:
 *   1. Real JSON-RPC `initialize`, `tools/list`, `resources/list`, `resources/read`
 *   2. Real `tools/call` (`host_status` and offline `project_list`)
 *   3. Exact parity between unzipped `hypit-mcp.mjs` and built `dist/mcp/cli.js`
 *   4. Zero broken relative imports among included `src/*.ts` files
 *   5. Standalone single-file execution (`hypit-mcp.mjs` copied alone into a separate empty dir)
 *
 * Usage:
 *   node scripts/mcp-bundle.mjs [--out <dir>]
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { unzipSync, zipSync } from "fflate";
import { queryLiveMcpServer, validateToolsListCompliance } from "./mcp-tools-list.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

const args = process.argv.slice(2);
let outDir = join(tmpdir(), "hypit-mcp-bundle");
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--") continue;
  if (args[i] === "--out") outDir = resolve(args[++i] ?? outDir);
  else throw new Error(`Unknown flag "${args[i]}".`);
}

const rootPkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
const version = rootPkg.version;

await mkdir(outDir, { recursive: true });

// 1. Read spec resources to embed directly into standalone hypit-mcp.mjs so resources/read
//    works identically even when hypit-mcp.mjs is moved alone or installed via npm.
const svmlText = await readFile(join(repoRoot, "packages", "nle", "SVML.md"), "utf8");
const sdkText = await readFile(join(repoRoot, "skills", "hypit", "references", "contracts", "components-and-render.md"), "utf8");
const embeddedResourcesBanner =
  `globalThis.__HYPIT_MCP_EMBEDDED_RESOURCES__ = ${JSON.stringify({
    "hypit://spec/svml": svmlText,
    "hypit://spec/sdk": sdkText,
  })};`;

// 2. Build a zero-node_modules standalone ESM bundle so `node hypit-mcp.mjs` runs immediately
//    after unzipping on any Node >= 24 machine without installing workspace packages.
const bundlePath = join(outDir, "hypit-mcp.mjs");
const bundleMeta = await esbuild({
  entryPoints: [join(repoRoot, "src", "mcp", "cli.ts")],
  outfile: bundlePath,
  bundle: true,
  metafile: true,
  platform: "node",
  format: "esm",
  target: "node24",
  conditions: ["hypit-source"],
  // `@hypit/project/node` re-exports ProjectComponentService (esbuild) alongside resolveNodeProjectBoundary.
  // Component compilation runs exclusively inside ApplicationHost, never inside the thin MCP client.
  plugins: [
    {
      name: "mcp-esbuild-stub",
      setup(build) {
        build.onResolve({ filter: /^esbuild$/ }, () => ({ path: "esbuild", namespace: "hypit-stub" }));
        build.onLoad({ filter: /.*/, namespace: "hypit-stub" }, () => ({
          contents: 'export function build() { throw new Error("esbuild runs inside ApplicationHost, not the MCP client."); }',
          loader: "js",
        }));
      },
    },
  ],
  banner: {
    js:
      'import { createRequire as __hypitCreateRequire } from "node:module"; const require = __hypitCreateRequire(import.meta.url);\n'
      + embeddedResourcesBanner,
  },
});
const bundleBytes = await readFile(bundlePath);

// 3. Capture live tools/list from the built distribution (`dist/mcp/cli.js`).
const fullLive = await queryLiveMcpServer({ profile: "full" });
const fullStats = validateToolsListCompliance(fullLive.toolsResp, "full", "2025-03-26");
const coreLive = await queryLiveMcpServer({ profile: "core" });
const coreStats = validateToolsListCompliance(coreLive.toolsResp, "core", "2025-03-26");

const fullJson = JSON.stringify(fullLive.toolsResp, null, 2) + "\n";
const coreJson = JSON.stringify(coreLive.toolsResp, null, 2) + "\n";
await writeFile(join(outDir, "tools-list.full.json"), fullJson, "utf8");
await writeFile(join(outDir, "tools-list.core.json"), coreJson, "utf8");

const destructiveTools = fullLive.toolsResp.result.tools.filter(t => t.annotations.destructiveHint === true);
const destructiveTable = destructiveTools
  .map(t => `| \`${t.name}\` | \`${t.annotations.openWorldHint ? "openWorld" : "local"}\` | ${t.description} |`)
  .join("\n");

const readmeMcp = `# Hypit MCP Server (v${version})

## Quick Start (Zero Install Required)
Requires **Node.js >= 24.0.0**. Unzip this archive into any empty directory and run:

\`\`\`bash
# Run the standalone MCP stdio server (default: --profile full, ${fullStats.toolCount} tools — 1:1 parity with hypit CLI)
node hypit-mcp.mjs

# Or run the non-destructive core profile (${coreStats.toolCount} tools, 0 destructive / 0 paid / 0 code)
node hypit-mcp.mjs --profile core

# Automated JSON-RPC 2.0 initialize + tools/list + resources/read + compliance check:
node scripts/mcp-tools-list.mjs --entry ./hypit-mcp.mjs --profile full
node scripts/mcp-tools-list.mjs --entry ./hypit-mcp.mjs --profile core
\`\`\`

## Standalone Bundle & Local Host Connection
- \`hypit-mcp.mjs\` (${(bundleBytes.byteLength / 1024).toFixed(1)} KB) embeds both \`hypit://spec/svml\` and \`hypit://spec/sdk\` so \`resources/read\` works even when \`hypit-mcp.mjs\` is copied alone.
- It connects to the local Hypit \`ApplicationHost\` over Unix Domain Socket / Windows Named Pipe (or an explicit \`--endpoint-file <path>\`).
- When running standalone (no sibling \`cli.js\`), \`hypit-mcp.mjs\` **never stops or hands over an existing compatible Host**; if no Host is running, it tries \`hypit\` on \`PATH\` or returns a clear error instructing the user to start Hypit Desktop or run \`hypit host start\`.

## Architecture & Tool Contract
- **Single Action Catalog -> Dual Thin Projections**: Both the \`hypit\` CLI (\`src/cli.ts\`) and \`hypit-mcp\` stdio MCP server (\`src/mcp/server.ts\`) are projected from the exact same typed Action Catalog (\`src/actions/\`) with 1:1 capability parity.
- **Discrete Validated Tools & Risk Separation**: Every model-callable operation has its own named tool, description, closed top-level object JSON Schema (\`type: "object"\`, \`additionalProperties: false\`), and all four explicit boolean MCP \`annotations\`.
  - Read-only tools (\`auth_status\`, \`host_status\`, etc.) never open browsers, touch the network (for \`openWorldHint: false\`), or mutate state.
  - All removal/deletion/clear operations are separated into explicit \`destructiveHint: true\` tools (\`nle_remove\`, \`canvas_remove\`, \`asset_remove\`, \`asset_remove_folder\`, \`project_unregister\`, \`project_trash\`, \`component_remove\`, \`comments_remove\`) so MCP clients prompt users for confirmation before executing.
  - No generic CLI wrapper, dynamic command dispatcher, or raw \`project.transact\` escape hatch is exposed.
- **Dynamic Payload Note**: \`execution_quote.input\` and \`execution_submit.input\` accept model-specific JSON validated dynamically against the model schema returned by \`execution_catalog\`, and \`canvas_edit\` \`input.set-value.value\` accepts literal JSON values. All other objects (including \`asset_update.libraryEdit\`) use closed JSON Schemas.
- **Protocol Version Negotiation**: Supports \`2025-06-18\`, \`2025-03-26\`, and \`2024-11-05\` (top-level \`Tool.title\` is emitted only for \`2025-06-18+\`; \`annotations.title\` is present on all versions).

## Profiles
- **\`--profile full\` (default, ${fullStats.toolCount} tools, ${(fullStats.bytes / 1024).toFixed(1)} KB)**: Complete 1:1 parity with the \`hypit\` CLI across 8 domains (Host & Studio, Project & Templates, Assets, Components & Library, NLE/SVML, Canvas, Execution & Auth, Comments).
- **\`--profile core\` (${coreStats.toolCount} tools, ${(coreStats.bytes / 1024).toFixed(1)} KB)**: Strictly read-only, additive/editing local operations, non-overwriting delivery, and non-charging quotes (\`destructiveHint: false\` on every tool, zero \`*.remove\` / \`*.clear\` / \`*.disconnect\` ops).

## Irreversible, Destructive, Paid & Code-Authoring Tools (\`destructiveHint: true\`, ${destructiveTools.length} total in \`full\`)

| Tool | Scope | Guardrails & Description |
| --- | --- | --- |
${destructiveTable}

Additional structural guardrails:
- **Paid actions (\`canvas_invoke\`, \`execution_submit\`)**: require an anti-drift lock token (\`ifRevision\`/\`ifQuote\` or \`ifBinding\`) obtained from a prior non-charging quote call (\`canvas_quote\` / \`execution_quote\`).
- **Component authoring (\`component_write\`, \`component_remove\`)**: strictly confined inside \`<project>/components/\` with realpath symlink escape protection and a 1 MiB file limit (see \`packages/application/src/node/project-inspect.ts\` and \`server.ts\`).
- **Exports (\`nle_export\`)**: confined inside the Project Boundary and never overwrite existing files.

## Source Package Contents
This archive intentionally omits non-standalone monorepo \`dist/\` build artifacts and includes readable source for:
- \`src/actions/\`, \`src/mcp/\`, \`src/cli.ts\`, \`src/cli/\`, and supporting \`src/*.ts\` modules (all relative imports self-contained)
- Key host boundary implementations: \`packages/application/src/node/{project-inspect,server,adopt-execution}.ts\`, \`packages/media/src/asset/service/library.ts\`, \`packages/nle/src/session/operations*\`
- Spec resources: \`packages/nle/SVML.md\`, \`skills/hypit/references/contracts/components-and-render.md\`
- Live responses: \`tools-list.full.json\` (${fullStats.toolCount} tools) and \`tools-list.core.json\` (${coreStats.toolCount} tools)
`;

const zipEntries = {
  "hypit-mcp.mjs": bundleBytes,
  "README-MCP.md": Buffer.from(readmeMcp, "utf8"),
  "tools-list.full.json": Buffer.from(fullJson, "utf8"),
  "tools-list.core.json": Buffer.from(coreJson, "utf8"),
};

async function addPath(relPath) {
  const abs = join(repoRoot, relPath);
  const info = await stat(abs);
  if (info.isFile()) {
    zipEntries[relPath] = await readFile(abs);
    return;
  }
  if (info.isDirectory()) {
    const entries = await readdir(abs, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".DS_Store") continue;
      await addPath(join(relPath, entry.name));
    }
  }
}

for (const rel of [
  "LICENSE",
  "package.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "src/actions",
  "src/mcp",
  "src/cli.ts",
  "src/cli",
  "src/application-endpoint.ts",
  "src/application-node.ts",
  "src/execution-hypihub.ts",
  "src/execution-node.ts",
  "src/hypihub-auth-node.ts",
  "src/hypihub-credential-node.ts",
  "src/hypit-account-node.ts",
  "src/local-endpoint.ts",
  "src/local-application.ts",
  "src/local-execution.ts",
  "src/local-execution-client.ts",
  "src/model-catalog-node.ts",
  "src/node-data-root.ts",
  "src/node-execution-binding.ts",
  "src/project-media.ts",
  "src/release.ts",
  "scripts/mcp-tools-list.mjs",
  "packages/application/src/node/adopt-execution.ts",
  "packages/application/src/node/project-inspect.ts",
  "packages/application/src/node/server.ts",
  "packages/media/src/asset/service/library.ts",
  "packages/nle/src/session/operations.ts",
  "packages/nle/src/session/operations",
  "packages/nle/SVML.md",
  "skills/hypit/references/contracts/components-and-render.md",
]) {
  await addPath(rel);
}

// 4. Verify zero broken relative imports across all included `src/*.ts` files.
const srcEntries = Object.keys(zipEntries).filter(p => p.startsWith("src/"));
const srcSet = new Set(srcEntries);
for (const sf of srcEntries) {
  const content = zipEntries[sf].toString("utf8");
  const re = /(?:from|import\s*\()\s*["'](\.\.?\/[^"']+)["']/gu;
  let match;
  while ((match = re.exec(content)) !== null) {
    const rel = match[1];
    const resolved = posix.normalize(posix.join(posix.dirname(sf), rel));
    const tsCandidate = resolved.replace(/\.js$/u, ".ts");
    if (!srcSet.has(tsCandidate) && !srcSet.has(resolved)) {
      throw new Error(`Archive source integrity check failed: ${sf} imports missing local file ${rel} (${tsCandidate}).`);
    }
  }
}

const zipBytes = zipSync(zipEntries, { level: 6 });
const zipPath = join(outDir, `hypit-mcp-${version}.zip`);
await writeFile(zipPath, zipBytes);

// Remove loose bundle file outside ZIP (keep clean artifacts: ZIP + 2 tools-list JSONs)
await rm(bundlePath, { force: true });

// 5. Extract ZIP into a completely empty temp dir and verify live JSON-RPC including real tools/call,
//    AND verify `hypit-mcp.mjs` copied totally alone into a separate empty dir!
const verifyDir = await mkdtemp(join(tmpdir(), "hypit-zip-verify-"));
const loneDir = await mkdtemp(join(tmpdir(), "hypit-lone-verify-"));
try {
  const extracted = unzipSync(zipBytes);
  for (const [entryPath, content] of Object.entries(extracted)) {
    const dest = join(verifyDir, entryPath);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }
  const unzippedEntry = join(verifyDir, "hypit-mcp.mjs");
  const nonexistentEndpoint = join(verifyDir, "does-not-exist-endpoint.json");

  const unzippedFull = await queryLiveMcpServer({
    serverEntry: unzippedEntry,
    cwd: verifyDir,
    profile: "full",
    protocolVersion: "2025-03-26",
    endpointFile: nonexistentEndpoint,
    callTools: [
      { name: "host_status", arguments: { includeHardware: false } },
      { name: "project_list", arguments: {} },
    ],
  });
  const unzippedFull20250618 = await queryLiveMcpServer({
    serverEntry: unzippedEntry,
    cwd: verifyDir,
    profile: "full",
    protocolVersion: "2025-06-18",
  });
  const unzippedCore = await queryLiveMcpServer({ serverEntry: unzippedEntry, cwd: verifyDir, profile: "core" });

  validateToolsListCompliance(unzippedFull.toolsResp, "full", "2025-03-26");
  validateToolsListCompliance(unzippedFull20250618.toolsResp, "full", "2025-06-18");
  validateToolsListCompliance(unzippedCore.toolsResp, "core", "2025-03-26");

  if (unzippedFull.initResp.result.serverInfo.version !== version) {
    throw new Error(`Unzipped serverInfo.version mismatch: expected ${version}, got ${unzippedFull.initResp.result.serverInfo.version}`);
  }
  if (JSON.stringify(unzippedFull.toolsResp) !== JSON.stringify(fullLive.toolsResp)) {
    throw new Error("Unzipped hypit-mcp.mjs tools/list (full) diverged from dist/mcp/cli.js!");
  }
  if (JSON.stringify(unzippedCore.toolsResp) !== JSON.stringify(coreLive.toolsResp)) {
    throw new Error("Unzipped hypit-mcp.mjs tools/list (core) diverged from dist/mcp/cli.js!");
  }
  if (!unzippedFull20250618.toolsResp.result.tools.every(t => typeof t.title === "string" && t.title.length > 0)) {
    throw new Error("Protocol 2025-06-18 tools/list must include top-level title.");
  }

  // Verify real tools/call results
  const hostStatusCall = unzippedFull.toolCalls.find(c => c.name === "host_status");
  const hostStatusText = hostStatusCall?.resp?.result?.content?.[0]?.text ?? "";
  if (!hostStatusText.includes('"host"') || !hostStatusText.includes('"stopped"')) {
    throw new Error(`Unzipped host_status tools/call did not report stopped host cleanly: ${hostStatusText.slice(0, 300)}`);
  }
  const projectListCall = unzippedFull.toolCalls.find(c => c.name === "project_list");
  const projectListText = projectListCall?.resp?.result?.content?.[0]?.text ?? "";
  if (!projectListCall?.resp?.result?.isError || projectListText.includes("cli.js")) {
    throw new Error(`Unzipped offline project_list returned unexpected error: ${projectListText.slice(0, 300)}`);
  }

  // Copy ONLY hypit-mcp.mjs alone to verify embedded resources work with zero sibling files
  const loneEntry = join(loneDir, "hypit-mcp.mjs");
  await writeFile(loneEntry, extracted["hypit-mcp.mjs"]);
  const loneRes = await queryLiveMcpServer({ serverEntry: loneEntry, cwd: loneDir, profile: "core" });
  if (!loneRes.svmlResp.result.contents[0].text.includes("SVML")) {
    throw new Error("Standalone single-file hypit://spec/svml resource read failed.");
  }
  if (!loneRes.sdkResp.result.contents[0].text.includes("defineComponent")) {
    throw new Error("Standalone single-file hypit://spec/sdk resource read failed.");
  }
} finally {
  await rm(verifyDir, { recursive: true, force: true });
  await rm(loneDir, { recursive: true, force: true });
}

// Print top bundle inputs for quick transparency
const topInputs = Object.entries(bundleMeta.metafile.inputs)
  .map(([file, info]) => ({ file, bytes: info.bytes }))
  .sort((a, b) => b.bytes - a.bytes)
  .slice(0, 5)
  .map(i => `${i.file}(${(i.bytes / 1024).toFixed(1)}KB)`)
  .join(", ");

console.log(`MCP bundle verified (empty-dir ZIP + single-file lone run + live tools/call) and written to ${outDir}:`);
console.log(`  ZIP:  ${zipPath} (${(zipBytes.byteLength / 1024).toFixed(1)} KB, ${Object.keys(zipEntries).length} files)`);
console.log(`  MJS:  ${(bundleBytes.byteLength / 1024).toFixed(1)} KB (top inputs: ${topInputs})`);
console.log(`  FULL: ${join(outDir, "tools-list.full.json")} (${fullStats.toolCount} tools, ro=${fullStats.readOnlyCount}, dest=${fullStats.destructiveCount}, open=${fullStats.openWorldCount}, ${(fullStats.bytes / 1024).toFixed(1)} KB, version=${version})`);
console.log(`  CORE: ${join(outDir, "tools-list.core.json")} (${coreStats.toolCount} tools, ro=${coreStats.readOnlyCount}, dest=${coreStats.destructiveCount}, open=${coreStats.openWorldCount}, ${(coreStats.bytes / 1024).toFixed(1)} KB, version=${version})`);
