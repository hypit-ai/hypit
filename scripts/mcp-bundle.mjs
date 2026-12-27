#!/usr/bin/env node
/**
 * Builds and self-verifies the Hypit Codex installable plugin ZIP + matching source archive
 * outside the repo (default: /tmp/hypit-mcp-bundle):
 *   - hypit-plugin-<version>-<profile>.zip  (exact installable plugin ZIP: plugin.json,
 *       .codex-plugin/plugin.json, .mcp.json, server/hypit-mcp.mjs, skills/hypit/, assets/icon.svg, LICENSE)
 *   - hypit-source-<version>.zip            (matching auditable source + plugin manifests + README-MCP.md
 *       + tools-list.core.json + tools-list.full.json)
 *   - tools-list.<profile>.json             (fresh tools/list for the shipping profile)
 *   - tools-list.full.json                  (full profile reference tools/list)
 *
 * Automated self-verification (runs in completely empty temp dirs, zero node_modules):
 *   1. Exact plugin ZIP extraction + launching exact command/args from `.mcp.json`
 *   2. Exact parity between packaged `server/hypit-mcp.mjs` and built `dist/mcp/cli.js`
 *   3. Closed-host read-only test: all host-dependent read-only tools + host_status with canary PATH
 *      asserting ZERO host auto-start attempts and clear setup instructions
 *   4. Simulated-host read-only test (unregistered AND registered project): asserting ZERO
 *      POST /api/application/projects/register or POST /api/application/projects mutations on reads
 *   5. Core destructive separation + canvas_invoke mandatory ifQuote test (zero requests forwarded)
 *   6. Source archive relative-import integrity + lone single-file hypit-mcp.mjs resource check
 *
 * Usage:
 *   node scripts/mcp-bundle.mjs [--out <dir>] [--profile core|full]
 */
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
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
let shippingProfile = "core";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--") continue;
  if (args[i] === "--out") outDir = resolve(args[++i] ?? outDir);
  else if (args[i] === "--profile") shippingProfile = (args[++i] ?? "core").trim().toLowerCase();
  else throw new Error(`Unknown flag "${args[i]}".`);
}
if (shippingProfile !== "core" && shippingProfile !== "full") {
  throw new Error(`Unsupported --profile "${shippingProfile}". Expected "core" or "full".`);
}

const rootPkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
const version = rootPkg.version;

await mkdir(outDir, { recursive: true });

// 1. Read spec resources to embed directly into standalone hypit-mcp.mjs so resources/read
//    works identically even when hypit-mcp.mjs is moved alone or installed inside a plugin.
const svmlText = await readFile(join(repoRoot, "packages", "nle", "SVML.md"), "utf8");
const sdkText = await readFile(join(repoRoot, "skills", "hypit", "references", "contracts", "components-and-render.md"), "utf8");
const embeddedResourcesBanner =
  `globalThis.__HYPIT_MCP_EMBEDDED_RESOURCES__ = ${JSON.stringify({
    "hypit://spec/svml": svmlText,
    "hypit://spec/sdk": sdkText,
  })};`;

// 2. Build a zero-node_modules standalone ESM bundle so `node server/hypit-mcp.mjs` runs immediately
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

// 4. Construct exact installable plugin manifest (.codex-plugin/plugin.json + portable plugin.json)
//    and MCP server config (.mcp.json) configured for the shipping profile.
const interfaceMeta = {
  displayName: "Hypit",
  shortDescription: "Direct, edit, and deliver videos with Hypit",
  longDescription:
    "Local-first video production plugin connected to Hypit ApplicationHost. "
    + "Inspect projects, assets, components, SVML timelines, Canvas boards, and review comments; "
    + "author additive timeline/canvas edits, validate renders, capture visual QC frames, and export locally.",
  developerName: "Hypit",
  category: "Video",
  capabilities: ["Interactive", "Write"],
  defaultPrompt: "Use $hypit to direct, edit, or revise the video from my brief and supplied material.",
  logo: "./assets/icon.svg",
  composerIcon: "./assets/icon.svg",
};

const portablePluginManifest = {
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  name: "hypit",
  version,
  description:
    "Local-first video production, SVML timeline editing, Canvas composition, and studio review via Hypit ApplicationHost.",
  author: {
    name: "Hypit",
    url: "https://hypit.ai",
  },
  homepage: "https://hypit.ai",
  license: "SEE LICENSE IN LICENSE",
  skills: "./skills/",
  mcpServers: "./.mcp.json",
  extensions: {
    "com.openai": {
      interface: interfaceMeta,
    },
  },
};

const codexPluginManifest = {
  name: "hypit",
  version,
  description: portablePluginManifest.description,
  author: portablePluginManifest.author,
  homepage: portablePluginManifest.homepage,
  license: portablePluginManifest.license,
  skills: "./skills/",
  mcpServers: "./.mcp.json",
  interface: interfaceMeta,
};

const mcpConfig = {
  mcpServers: {
    hypit: {
      type: "stdio",
      command: "node",
      args: ["./server/hypit-mcp.mjs", "--profile", shippingProfile],
    },
  },
};

const portableManifestJson = JSON.stringify(portablePluginManifest, null, 2) + "\n";
const codexManifestJson = JSON.stringify(codexPluginManifest, null, 2) + "\n";
const mcpConfigJson = JSON.stringify(mcpConfig, null, 2) + "\n";
const iconBytes = await readFile(join(repoRoot, "packages", "studio", "src", "browser", "assets", "favicon.svg"));
const licenseBytes = await readFile(join(repoRoot, "LICENSE"));

async function collectDirEntries(targetMap, relPath, destPrefix = relPath) {
  const abs = join(repoRoot, relPath);
  const info = await stat(abs);
  if (info.isFile()) {
    targetMap[destPrefix] = await readFile(abs);
    return;
  }
  if (info.isDirectory()) {
    const entries = await readdir(abs, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".DS_Store") continue;
      await collectDirEntries(targetMap, join(relPath, entry.name), posix.join(destPrefix, entry.name));
    }
  }
}

// 5. Build the exact installable plugin ZIP (`hypit-plugin-<version>-<profile>.zip`).
const pluginZipEntries = {
  "plugin.json": Buffer.from(portableManifestJson, "utf8"),
  ".codex-plugin/plugin.json": Buffer.from(codexManifestJson, "utf8"),
  ".mcp.json": Buffer.from(mcpConfigJson, "utf8"),
  "server/hypit-mcp.mjs": bundleBytes,
  "assets/icon.svg": iconBytes,
  "LICENSE": licenseBytes,
};
await collectDirEntries(pluginZipEntries, "skills/hypit", "skills/hypit");

const pluginZipBytes = zipSync(pluginZipEntries, { level: 6 });
const pluginZipPath = join(outDir, `hypit-plugin-${version}-${shippingProfile}.zip`);
await writeFile(pluginZipPath, pluginZipBytes);

// 6. Build the matching auditable source archive (`hypit-source-<version>.zip`).
const destructiveTools = fullLive.toolsResp.result.tools.filter(t => t.annotations.destructiveHint === true);
const destructiveTable = destructiveTools
  .map(t => `| \`${t.name}\` | \`${t.annotations.openWorldHint ? "openWorld" : "local"}\` | ${t.description} |`)
  .join("\n");

const readmeMcp = `# Hypit Codex Plugin & MCP Server (v${version})

## Shipping Profile: \`${shippingProfile}\`
- **Installable Plugin ZIP**: \`hypit-plugin-${version}-${shippingProfile}.zip\`
  - \`plugin.json\` & \`.codex-plugin/plugin.json\` (manifest)
  - \`.mcp.json\` (configured with \`node ./server/hypit-mcp.mjs --profile ${shippingProfile}\`)
  - \`server/hypit-mcp.mjs\` (${(bundleBytes.byteLength / 1024).toFixed(1)} KB standalone Node >= 24 ESM bundle with embedded \`hypit://spec/svml\` and \`hypit://spec/sdk\`)
  - \`skills/hypit/\` (complete skill & contract references)
  - \`assets/icon.svg\` & \`LICENSE\`
- **Matching Source Archive**: \`hypit-source-${version}.zip\`
- **Live \`tools/list\`**: \`tools-list.${shippingProfile}.json\` (${(shippingProfile === "core" ? coreStats : fullStats).toolCount} tools) and \`tools-list.full.json\` (${fullStats.toolCount} tools)

## Quick Start (Zero Install Required)
Requires **Node.js >= 24.0.0**. Unzip \`hypit-plugin-${version}-${shippingProfile}.zip\` into any empty directory and run:

\`\`\`bash
# Run the exact MCP command configured in .mcp.json:
node ./server/hypit-mcp.mjs --profile ${shippingProfile}

# Automated JSON-RPC 2.0 initialize + tools/list + resources/read + compliance check:
node scripts/mcp-tools-list.mjs --entry ./server/hypit-mcp.mjs --profile ${shippingProfile}
node scripts/mcp-tools-list.mjs --entry ./server/hypit-mcp.mjs --profile full
\`\`\`

## Section 6.3 Compliance & Guardrails
- **Side-effect-free reads**: All ${coreStats.readOnlyCount} read-only tools (\`readOnlyHint: true\`) never auto-start ApplicationHost or ExecutionHost when Hypit is closed, and never call \`POST /api/application/projects/register\` or implicitly register projects. When Host is closed or a project is unregistered, reads return clear setup instructions.
- **Destructive separation**: \`--profile core\` (${coreStats.toolCount} tools) has \`destructiveHint: false\` on every tool:
  - \`execution_set_default\` requires a non-empty \`model\` (clearing a saved preference is separated into \`destructive\` tier \`execution_clear_default\`).
  - \`asset_adopt\` (which releases the ephemeral Delivery Spool by default) is separated into \`destructive\` tier with \`destructiveHint: true\`.
  - \`media.replace\` and \`transition.replace\` are separated into \`destructive\` tier \`nle_replace\` (\`destructiveHint: true\`).
  - \`canvas_edit\` requires \`value\` on \`input.set-value\` and omits \`replace-all\` (both clear and replace-all live in \`destructive\` tier \`canvas_remove\`).
- **Paid tool anti-drift protection**: \`canvas_invoke\` requires both \`ifRevision\` and \`ifQuote\` (from \`canvas_quote\`), and \`execution_submit\` requires \`ifBinding\` (from \`execution_quote\`). Requests missing these tokens are rejected locally by the MCP server before contacting the Host.

## Destructive, Paid & Code-Authoring Tools (\`destructiveHint: true\`, ${destructiveTools.length} total in \`full\`, 0 in \`core\`)

| Tool | Scope | Guardrails & Description |
| --- | --- | --- |
${destructiveTable}
`;

const sourceZipEntries = {
  "plugin.json": Buffer.from(portableManifestJson, "utf8"),
  ".codex-plugin/plugin.json": Buffer.from(codexManifestJson, "utf8"),
  ".mcp.json": Buffer.from(mcpConfigJson, "utf8"),
  "README-MCP.md": Buffer.from(readmeMcp, "utf8"),
  "tools-list.full.json": Buffer.from(fullJson, "utf8"),
  "tools-list.core.json": Buffer.from(coreJson, "utf8"),
};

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
  "src/content-grant-node.ts",
  "src/execution-hypihub.ts",
  "src/execution-node.ts",
  "src/hypihub-auth-node.ts",
  "src/hypihub-credential-node.ts",
  "src/hypihub-managed-credential.ts",
  "src/hypit-account-node.ts",
  "src/local-endpoint.ts",
  "src/local-application.ts",
  "src/local-execution.ts",
  "src/local-execution-client.ts",
  "src/model-catalog-node.ts",
  "src/node-data-root.ts",
  "src/node-execution-binding.ts",
  "src/project-cover.ts",
  "src/project-media.ts",
  "src/release.ts",
  "scripts/mcp-tools-list.mjs",
  "scripts/mcp-bundle.mjs",
  "packages/application/src/node/adopt-execution.ts",
  "packages/application/src/node/project-inspect.ts",
  "packages/application/src/node/http",
  "packages/media/src/asset/service/service.ts",
  "packages/nle/src/session/operations.ts",
  "packages/nle/src/session/operations",
  "packages/nle/SVML.md",
  "packages/studio/src/browser/assets/favicon.svg",
  "skills/hypit",
]) {
  await collectDirEntries(sourceZipEntries, rel, rel);
}

// Verify zero broken relative imports across all included `src/*.ts` files.
const srcEntries = Object.keys(sourceZipEntries).filter(p => p.startsWith("src/"));
const srcSet = new Set(srcEntries);
for (const sf of srcEntries) {
  const content = sourceZipEntries[sf].toString("utf8");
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

const sourceZipBytes = zipSync(sourceZipEntries, { level: 6 });
const sourceZipPath = join(outDir, `hypit-source-${version}.zip`);
await writeFile(sourceZipPath, sourceZipBytes);

// Remove loose bundle file outside ZIP
await rm(bundlePath, { force: true });

// 7. Comprehensive self-verification in completely empty temp directories!
async function startSimulatedHost(options) {
  const requests = [];
  let registeredProjects = options.projects ?? [];
  const activeLeases = new Map();
  let nextLease = 1;
  let nextSession = 1;
  let origin = "";
  const token = "sim-host-token";
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const rawBody = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "GET", pathname: url.pathname, search: url.search, body: rawBody });
      const send = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "GET" && url.pathname === "/api/health") {
        send(200, { service: "hypit.application", instance: "sim-inst", release: version, protocolVersion: 1, process: process.pid });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/application") {
        send(200, { projects: registeredProjects });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/application/projects") {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const matched = body.id
          ? registeredProjects.find(p => p.id === body.id)
          : registeredProjects.find(p => p.root === body.root);
        const handle = `project-lease_sim_${nextLease++}`;
        const projectId = matched?.id ?? "dir-sim-1";
        const root = matched?.root ?? body.root ?? "";
        activeLeases.set(handle, { id: projectId, root });
        send(201, { handle, project: projectId });
        return;
      }
      if (req.method === "GET" && /^\/api\/application\/project-leases\/[^/]+$/u.test(url.pathname)) {
        const handle = decodeURIComponent(url.pathname.split("/").pop());
        const lease = activeLeases.get(handle);
        if (!lease) { send(404, { error: "lease not found", code: "project-lease-not-found" }); return; }
        send(200, { boundary: { root: lease.root, manifest: { format: "hypit.project", name: "Sim Project" } }, documents: [] });
        return;
      }
      if (req.method === "DELETE" && /^\/api\/application\/project-leases\/[^/]+$/u.test(url.pathname)) {
        const handle = decodeURIComponent(url.pathname.split("/").pop());
        activeLeases.delete(handle);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/application/sessions") {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const handle = `session_sim_${nextSession++}`;
        send(201, { handle, project: "dir-sim-1", product: body.product, url: `${origin}/sessions/${handle}/` });
        return;
      }
      if (req.method === "DELETE" && /^\/api\/application\/sessions\/[^/]+$/u.test(url.pathname)) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && /^\/sessions\/[^/]+\/api\/inspect$/u.test(url.pathname)) {
        send(200, {
          mode: "overview",
          document: "timeline.svml",
          revision: "rev-1",
          composition: {
            id: "main",
            name: "Main",
            canvas: { width: 1920, height: 1080 },
            editRate: { numerator: 24, denominator: 1 },
            durationSeconds: 1,
            totalFrames: 24,
          },
          tracks: [],
          audioBuses: [],
          transitions: [],
          crossfades: [],
          compositions: [{ id: "main", name: "Main", root: true }],
        });
        return;
      }
      if (req.method === "POST" && /^\/sessions\/[^/]+\/api\/validate$/u.test(url.pathname)) {
        send(200, {
          ok: true,
          document: "timeline.svml",
          revision: "rev-1",
          composition: "main",
          canvas: { width: 1920, height: 1080 },
          editRate: { numerator: 24, denominator: 1 },
          tracks: 0,
          items: 0,
          transitions: 0,
          crossfades: 0,
          durationSeconds: 1,
          totalFrames: 24,
          diagnostics: [],
        });
        return;
      }
      if (req.method === "POST" && /^\/sessions\/[^/]+\/api\/observe$/u.test(url.pathname)) {
        send(200, { kind: "board", revision: "rev-1", document: { format: "hypit.canvas", name: "Sim", nodes: [], edges: [], layout: {}, results: {} } });
        return;
      }
      if (req.method === "POST" && /^\/sessions\/[^/]+\/api\/quote$/u.test(url.pathname)) {
        send(200, { revision: "rev-1", quoteId: "q-sim-1", needs: [] });
        return;
      }
      if (req.method === "POST" && /^\/sessions\/[^/]+\/api\/invocations\/wait$/u.test(url.pathname)) {
        send(200, { revision: "rev-1", runs: [], outputs: [] });
        return;
      }
      if (req.method === "GET" && /^\/api\/application\/projects\/[^/]+$/u.test(url.pathname)) {
        const id = decodeURIComponent(url.pathname.split("/").pop());
        const proj = registeredProjects.find(p => p.id === id);
        if (!proj) { send(404, { error: "not found", code: "project-not-found" }); return; }
        send(200, { id: proj.id, root: proj.root, name: proj.name, open: false, sessions: [] });
        return;
      }
      if (req.method === "GET" && /^\/api\/projects\/[^/]+\/assets$/u.test(url.pathname)) {
        send(200, { id: "proj-sim-1", root: registeredProjects[0]?.root ?? "", generation: 1, entries: [] });
        return;
      }
      if (req.method === "GET" && /^\/api\/projects\/[^/]+\/comments$/u.test(url.pathname)) {
        send(200, { id: "proj-sim-1", root: registeredProjects[0]?.root ?? "", comments: [] });
        return;
      }
      if (req.method === "GET" && /^\/api\/projects\/[^/]+\/components$/u.test(url.pathname)) {
        send(200, { id: "proj-sim-1", root: registeredProjects[0]?.root ?? "", local: [], diagnostics: [], offerings: [], reconstructions: [] });
        return;
      }
      if (req.method === "GET" && /^\/api\/projects\/[^/]+\/components\/file$/u.test(url.pathname)) {
        send(200, { id: "proj-sim-1", path: "components/demo.ts", size: 14, content: "export default" });
        return;
      }
      send(500, { error: `Unexpected simulated host request: ${req.method} ${url.pathname}` });
    });
  });

  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  origin = `http://127.0.0.1:${address.port}`;
  const endpointFile = join(options.dir, "sim-host-endpoint.json");
  await writeFile(endpointFile, JSON.stringify({
    format: "hypit.application-endpoint",
    origin,
    token,
    instance: "sim-inst",
    release: version,
    protocolVersion: 1,
    process: process.pid,
  }), "utf8");

  return {
    endpointFile,
    requests,
    setProjects(next) { registeredProjects = next; },
    clearRequests() { requests.length = 0; },
    async close() { await new Promise(r => server.close(r)); },
  };
}

const verifyDir = await mkdtemp(join(tmpdir(), "hypit-plugin-verify-"));
const loneDir = await mkdtemp(join(tmpdir(), "hypit-lone-verify-"));
const canaryDir = await mkdtemp(join(tmpdir(), "hypit-canary-bin-"));
const projectDirRaw = await mkdtemp(join(tmpdir(), "hypit-sim-project-"));
const projectDir = await realpath(projectDirRaw);
const simDir = await mkdtemp(join(tmpdir(), "hypit-sim-host-"));
let simHost;

try {
  // Extract installable plugin ZIP
  const extracted = unzipSync(pluginZipBytes);
  for (const [entryPath, content] of Object.entries(extracted)) {
    const dest = join(verifyDir, entryPath);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }

  // Validate manifest & .mcp.json inside extracted plugin
  const parsedRootManifest = JSON.parse(await readFile(join(verifyDir, "plugin.json"), "utf8"));
  const parsedCodexManifest = JSON.parse(await readFile(join(verifyDir, ".codex-plugin", "plugin.json"), "utf8"));
  const parsedMcpConfig = JSON.parse(await readFile(join(verifyDir, ".mcp.json"), "utf8"));
  if (parsedRootManifest.version !== version || parsedCodexManifest.version !== version) {
    throw new Error("Plugin manifest version mismatch.");
  }
  const serverDef = parsedMcpConfig.mcpServers?.hypit;
  if (!serverDef || serverDef.command !== "node" || !Array.isArray(serverDef.args)) {
    throw new Error(".mcp.json missing valid hypit stdio server config.");
  }
  const unzippedEntry = resolve(verifyDir, serverDef.args[0]);
  await stat(unzippedEntry);
  await stat(join(verifyDir, "skills", "hypit", "SKILL.md"));
  await stat(join(verifyDir, "assets", "icon.svg"));

  // Parity checks against dist/mcp/cli.js
  const unzippedCore = await queryLiveMcpServer({ serverEntry: unzippedEntry, cwd: verifyDir, profile: "core" });
  const unzippedFull = await queryLiveMcpServer({ serverEntry: unzippedEntry, cwd: verifyDir, profile: "full" });
  const unzippedCore20250618 = await queryLiveMcpServer({
    serverEntry: unzippedEntry,
    cwd: verifyDir,
    profile: "core",
    protocolVersion: "2025-06-18",
  });
  validateToolsListCompliance(unzippedCore.toolsResp, "core", "2025-03-26");
  validateToolsListCompliance(unzippedFull.toolsResp, "full", "2025-03-26");
  validateToolsListCompliance(unzippedCore20250618.toolsResp, "core", "2025-06-18");

  if (unzippedCore.initResp.result.serverInfo.version !== version) {
    throw new Error(`Unzipped serverInfo.version mismatch: expected ${version}, got ${unzippedCore.initResp.result.serverInfo.version}`);
  }
  if (JSON.stringify(unzippedCore.toolsResp) !== JSON.stringify(coreLive.toolsResp)) {
    throw new Error("Unzipped server/hypit-mcp.mjs tools/list (core) diverged from dist/mcp/cli.js!");
  }
  if (JSON.stringify(unzippedFull.toolsResp) !== JSON.stringify(fullLive.toolsResp)) {
    throw new Error("Unzipped server/hypit-mcp.mjs tools/list (full) diverged from dist/mcp/cli.js!");
  }
  if (!unzippedCore20250618.toolsResp.result.tools.every(t => typeof t.title === "string" && t.title.length > 0)) {
    throw new Error("Protocol 2025-06-18 tools/list must include top-level title.");
  }

  // Prepare temp project with hypit.project.json
  await writeFile(join(projectDir, "hypit.project.json"), JSON.stringify({ id: "proj-sim-1", name: "Sim Project" }), "utf8");

  // TEST A: Closed-Host read-only test with canary `hypit` binary in PATH!
  const canaryLog = join(canaryDir, "spawned.log");
  const canaryBin = join(canaryDir, "hypit");
  await writeFile(canaryBin, `#!/bin/sh\necho "$@" >> "${canaryLog}"\nexit 1\n`, "utf8");
  await chmod(canaryBin, 0o755);

  const nonexistentEndpoint = join(verifyDir, "does-not-exist-endpoint.json");
  const hostReadOnlyCalls = [
    { name: "host_status", arguments: { includeHardware: true } },
    { name: "jobs_list", arguments: {} },
    { name: "studio_context", arguments: {} },
    { name: "project_list", arguments: {} },
    { name: "project_inspect", arguments: { target: projectDir } },
    { name: "asset_inspect", arguments: { project: projectDir } },
    { name: "pack_list", arguments: {} },
    { name: "component_inspect", arguments: { project: projectDir } },
    { name: "component_read", arguments: { project: projectDir, path: "components/demo.ts" } },
    { name: "nle_inspect", arguments: { project: projectDir } },
    { name: "nle_validate", arguments: { project: projectDir } },
    { name: "canvas_inspect", arguments: { project: projectDir } },
    { name: "canvas_quote", arguments: { project: projectDir, node: "n1" } },
    { name: "canvas_wait", arguments: { project: projectDir, node: "n1" } },
    { name: "auth_status", arguments: {} },
    { name: "execution_catalog", arguments: {} },
    { name: "execution_quote", arguments: { capability: "openai/gpt-image-1", input: {} } },
    { name: "execution_observe", arguments: { invocation: "inv-1" } },
    { name: "comments_list", arguments: { project: projectDir } },
  ];

  const closedHostRun = await queryLiveMcpServer({
    serverEntry: unzippedEntry,
    cwd: verifyDir,
    profile: "core",
    endpointFile: nonexistentEndpoint,
    env: { ...process.env, PATH: `${canaryDir}:${process.env.PATH ?? ""}` },
    callTools: hostReadOnlyCalls,
  });

  const canaryTriggered = await stat(canaryLog).then(() => true, () => false);
  if (canaryTriggered) {
    const invocations = await readFile(canaryLog, "utf8");
    throw new Error(`Read-only tool tried to spawn hypit when Host was closed! Invocations:\n${invocations}`);
  }
  for (const call of closedHostRun.toolCalls) {
    const text = call.resp?.result?.content?.[0]?.text ?? "";
    if (call.name === "host_status") {
      if (call.resp?.result?.isError || !text.includes('"stopped"')) {
        throw new Error(`Closed-host host_status failed: ${text.slice(0, 300)}`);
      }
    } else if (!call.resp?.result?.isError || !text.includes("host-not-running")) {
      throw new Error(`Closed-host read-only tool ${call.name} did not return host-not-running setup error: ${text.slice(0, 300)}`);
    }
  }

  // TEST B: Simulated Host read-only test (unregistered disk project -> succeeds via ephemeral lease with ZERO register/persistent mutations)
  simHost = await startSimulatedHost({ dir: simDir, projects: [] });
  const isPersistentMutation = (r) =>
    r.pathname === "/api/application/projects/register"
    || r.pathname === "/api/application/projects/create"
    || r.pathname === "/api/application/projects/initialize"
    || r.method === "PATCH"
    || (r.method === "POST" && /^\/api\/projects\/[^/]+\//u.test(r.pathname))
    || (r.method === "DELETE" && /^\/api\/projects\/[^/]+\//u.test(r.pathname))
    || (r.method === "POST" && /^\/sessions\/[^/]+\/api\/(?:apply|operate|history\/)/u.test(r.pathname));
  const projectScopedReads = [
    { name: "asset_inspect", arguments: { project: projectDir } },
    { name: "comments_list", arguments: { project: projectDir } },
    { name: "component_inspect", arguments: { project: projectDir } },
    { name: "component_read", arguments: { project: projectDir, path: "components/demo.ts" } },
    { name: "project_inspect", arguments: { target: projectDir } },
    { name: "nle_inspect", arguments: { project: projectDir } },
    { name: "nle_validate", arguments: { project: projectDir } },
    { name: "canvas_inspect", arguments: { project: projectDir } },
    { name: "canvas_quote", arguments: { project: projectDir, node: "n1" } },
    { name: "canvas_wait", arguments: { project: projectDir, node: "n1" } },
  ];
  const unregRun = await queryLiveMcpServer({
    serverEntry: unzippedEntry,
    cwd: verifyDir,
    profile: "core",
    endpointFile: simHost.endpointFile,
    callTools: projectScopedReads,
  });
  const unregPersistentWrites = simHost.requests.filter(isPersistentMutation);
  if (unregPersistentWrites.length > 0) {
    throw new Error(`Read-only tools sent persistent mutation requests for unregistered project: ${JSON.stringify(unregPersistentWrites)}`);
  }
  for (const call of unregRun.toolCalls) {
    if (call.resp?.result?.isError) {
      throw new Error(`Unregistered-project read tool ${call.name} unexpectedly failed: ${call.resp?.result?.content?.[0]?.text}`);
    }
  }

  // TEST C: Simulated Host read-only test (registered project -> ZERO POST /projects/register)
  simHost.clearRequests();
  simHost.setProjects([{ id: "proj-sim-1", name: "Sim Project", root: projectDir, open: false, sessions: [] }]);
  const regRun = await queryLiveMcpServer({
    serverEntry: unzippedEntry,
    cwd: verifyDir,
    profile: "core",
    endpointFile: simHost.endpointFile,
    callTools: [
      { name: "asset_inspect", arguments: { project: projectDir } },
      { name: "comments_list", arguments: { project: projectDir } },
      { name: "component_inspect", arguments: { project: projectDir } },
      { name: "component_read", arguments: { project: projectDir, path: "components/demo.ts" } },
      { name: "project_inspect", arguments: { target: projectDir } },
    ],
  });
  const regPersistentWrites = simHost.requests.filter(isPersistentMutation);
  if (regPersistentWrites.length > 0) {
    throw new Error(`Read-only tools sent persistent mutation requests for registered project: ${JSON.stringify(regPersistentWrites)}`);
  }
  for (const call of regRun.toolCalls) {
    if (call.resp?.result?.isError) {
      throw new Error(`Registered-project read tool ${call.name} unexpectedly failed: ${call.resp?.result?.content?.[0]?.text}`);
    }
  }

  // TEST D: Core destructive separation + canvas_invoke mandatory ifQuote (ZERO requests forwarded!)
  simHost.clearRequests();
  const coreGuardRun = await queryLiveMcpServer({
    serverEntry: unzippedEntry,
    cwd: verifyDir,
    profile: "core",
    endpointFile: simHost.endpointFile,
    callTools: [
      { name: "execution_set_default", arguments: { protocol: "image-generation.v1" } },
      { name: "execution_set_default", arguments: { protocol: "image-generation.v1", model: null } },
      { name: "nle_edit_timeline", arguments: { project: projectDir, operations: [{ kind: "media.replace", item: "i1", media: { path: "a" } }] } },
      { name: "nle_effects", arguments: { project: projectDir, operations: [{ kind: "transition.replace", transition: "t1", component: "c1" }] } },
      { name: "canvas_edit", arguments: { project: projectDir, operations: [{ kind: "input.set-value", node: "n1", input: "prompt" }] } },
      { name: "canvas_edit", arguments: { project: projectDir, operations: [{ kind: "input.set-resource", node: "n1", input: "img", mutation: { action: "replace-all", items: [] } }] } },
    ],
  });
  const coreGuardForward = simHost.requests.filter(r => r.pathname !== "/api/health");
  if (coreGuardForward.length > 0) {
    throw new Error(`Core destructive guard leaked requests to Host: ${JSON.stringify(coreGuardForward)}`);
  }
  for (const call of coreGuardRun.toolCalls) {
    if (!call.resp?.result?.isError) {
      throw new Error(`Core destructive guard failed to reject ${call.name}!`);
    }
  }

  // canvas_invoke without ifQuote in full profile must be rejected before hitting Host
  simHost.clearRequests();
  const invokeGuardRun = await queryLiveMcpServer({
    serverEntry: unzippedEntry,
    cwd: verifyDir,
    profile: "full",
    endpointFile: simHost.endpointFile,
    callTools: [
      { name: "canvas_invoke", arguments: { project: projectDir, node: "n1", ifRevision: "rev-1" } },
    ],
  });
  const invokeForward = simHost.requests.filter(r => r.pathname !== "/api/health");
  if (invokeForward.length > 0) {
    throw new Error(`canvas_invoke without ifQuote forwarded request to Host: ${JSON.stringify(invokeForward)}`);
  }
  if (!invokeGuardRun.toolCalls[0]?.resp?.result?.isError) {
    throw new Error("canvas_invoke without ifQuote was not rejected!");
  }

  // TEST E: Copy ONLY server/hypit-mcp.mjs alone to verify embedded resources work with zero sibling files
  const loneEntry = join(loneDir, "hypit-mcp.mjs");
  await writeFile(loneEntry, extracted["server/hypit-mcp.mjs"]);
  const loneRes = await queryLiveMcpServer({ serverEntry: loneEntry, cwd: loneDir, profile: "core" });
  if (!loneRes.svmlResp.result.contents[0].text.includes("SVML")) {
    throw new Error("Standalone single-file hypit://spec/svml resource read failed.");
  }
  if (!loneRes.sdkResp.result.contents[0].text.includes("defineComponent")) {
    throw new Error("Standalone single-file hypit://spec/sdk resource read failed.");
  }
} finally {
  if (simHost !== undefined) await simHost.close();
  await rm(verifyDir, { recursive: true, force: true });
  await rm(loneDir, { recursive: true, force: true });
  await rm(canaryDir, { recursive: true, force: true });
  await rm(projectDirRaw, { recursive: true, force: true });
  await rm(simDir, { recursive: true, force: true });
}

const topInputs = Object.entries(bundleMeta.metafile.inputs)
  .map(([file, info]) => ({ file, bytes: info.bytes }))
  .sort((a, b) => b.bytes - a.bytes)
  .slice(0, 5)
  .map(i => `${i.file}(${(i.bytes / 1024).toFixed(1)}KB)`)
  .join(", ");

console.log(`MCP plugin & source verified (plugin ZIP + closed-host 19 reads + simulated-host 0-register + core destructive guards + canvas_invoke ifQuote) and written to ${outDir}:`);
console.log(`  PLUGIN: ${pluginZipPath} (${(pluginZipBytes.byteLength / 1024).toFixed(1)} KB, ${Object.keys(pluginZipEntries).length} files)`);
console.log(`  SOURCE: ${sourceZipPath} (${(sourceZipBytes.byteLength / 1024).toFixed(1)} KB, ${Object.keys(sourceZipEntries).length} files)`);
console.log(`  MJS:    ${(bundleBytes.byteLength / 1024).toFixed(1)} KB (top inputs: ${topInputs})`);
console.log(`  CORE:   ${join(outDir, "tools-list.core.json")} (${coreStats.toolCount} tools, ro=${coreStats.readOnlyCount}, dest=${coreStats.destructiveCount}, open=${coreStats.openWorldCount}, ${(coreStats.bytes / 1024).toFixed(1)} KB, version=${version})`);
console.log(`  FULL:   ${join(outDir, "tools-list.full.json")} (${fullStats.toolCount} tools, ro=${fullStats.readOnlyCount}, dest=${fullStats.destructiveCount}, open=${fullStats.openWorldCount}, ${(fullStats.bytes / 1024).toFixed(1)} KB, version=${version})`);
