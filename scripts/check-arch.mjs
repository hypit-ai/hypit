#!/usr/bin/env node
/**
 * Hypit architectural invariant gate (`pnpm run check:arch`).
 *
 * Mechanically enforces single-authority, zero-hardcoding, single-GPU-allocator,
 * and zero-ghost-code invariants across the monorepo so regressions cannot silently
 * re-accumulate across refactor rounds.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(here, "..");

/** @type {Array<{ rule: string; file: string; line?: number; message: string }>} */
const violations = [];

function walkTsFiles(dir) {
  /** @type {string[]} */
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (name.endsWith(".ts") || name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function report(rule, filePath, message, line) {
  violations.push({
    rule,
    file: relative(repoRoot, filePath).replaceAll("\\", "/"),
    ...(line === undefined ? {} : { line }),
    message,
  });
}

function checkRegexForbidden(rule, files, regex, describe) {
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const globalRe = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
    let match;
    while ((match = globalRe.exec(text)) !== null) {
      report(rule, file, describe(match[0]), lineNumberAt(text, match.index));
    }
  }
}

// 1. Core packages must never reference official fine/content packages (D8 boundary).
const CORE_PACKAGES = ["temporal", "media", "project", "picture-program", "render-local", "nle"];
const FINE_PKG_RE = /@hypit(?:\.core)?\/(?:color-fine|motion-fine|text-fine|audio-fine|picture-elements|ranking-board)\b/;
for (const pkg of CORE_PACKAGES) {
  const files = walkTsFiles(join(repoRoot, "packages", pkg, "src"));
  checkRegexForbidden(
    "core-no-fine-pkg",
    files,
    FINE_PKG_RE,
    m => `Core package "@hypit/${pkg}" must not reference official fine package "${m}".`,
  );
}

// 2. @hypit/media must remain 100% WebGPU/WGSL-free.
checkRegexForbidden(
  "media-no-wgsl",
  walkTsFiles(join(repoRoot, "packages", "media", "src")),
  /@(?:fragment|compute|vertex)\b|\bWGSL_[A-Z0-9_]+\b/,
  m => `@hypit/media must stay GPU-agnostic (found "${m}").`,
);

// 3. Official fine packages must not emit JS evaluate strings, `new Function`, or `b.u_is_linear` branches.
for (const pkg of ["color-fine", "motion-fine", "audio-fine"]) {
  const files = walkTsFiles(join(repoRoot, "packages", pkg, "src"));
  checkRegexForbidden(
    "fine-no-js-eval",
    files,
    /\bnew Function\b|\bevaluate\s*:\s*[`'"\n]|\bb\.u_is_linear\b/,
    m => `@hypit/${pkg} must use declarative builtin evaluators and workingColorSpace instead of "${m.trim()}".`,
  );
}

// 4. Browser compositor: single GPU resource allocator (`gpu-ledger.ts`), zero count-based LRUs, zero Worker ghosts.
const browserFiles = walkTsFiles(join(repoRoot, "packages", "picture-program", "src", "browser"));
for (const file of browserFiles) {
  const rel = relative(repoRoot, file).replaceAll("\\", "/");
  const text = readFileSync(file, "utf8");
  const isLedgerOrTypes =
    rel.endsWith("compositor/gpu-ledger.ts")
    || rel.endsWith("browser/webgpu-types.ts");
  if (!isLedgerOrTypes) {
    const rawAllocRe = /\.\s*create(?:Texture|Buffer)\s*\(/g;
    let m;
    while ((m = rawAllocRe.exec(text)) !== null) {
      report(
        "single-gpu-allocator",
        file,
        `Raw WebGPU allocation "${m[0]}" must route through allocTrackedTexture/allocTrackedBuffer in gpu-ledger.ts.`,
        lineNumberAt(text, m.index),
      );
    }
  }
  const ghostRe = /\b(?:maxSurfacePoolCount|MAX_VIDEO_FRAME_CACHE_COUNT|MAX_CACHED_FLOW_PAIRS)\b|origin\s*(?:===|!==|:)\s*"(?:normalized|coded)"|\.(?:naturalWidth|naturalHeight|videoWidth|videoHeight)\b/g;
  let gm;
  while ((gm = ghostRe.exec(text)) !== null) {
    report(
      "worker-no-ghosts-or-count-lru",
      file,
      `Forbidden competing count-LRU or Worker ghost construct "${gm[0]}".`,
      lineNumberAt(text, gm.index),
    );
  }
}

// 5. Render-local FFmpeg/FFprobe spawns must pass `mediaProcessEnv()` or use `runBoundedMediaProcess` / `runMediaProcessLines`.
const renderLocalFiles = walkTsFiles(join(repoRoot, "packages", "render-local", "src"));
for (const file of renderLocalFiles) {
  const rel = relative(repoRoot, file).replaceAll("\\", "/");
  if (rel.endsWith("media/process.ts") || rel.includes("/chromium/") || rel.endsWith("chromium.ts") || rel.endsWith("process-tree.ts")) continue;
  const text = readFileSync(file, "utf8");
  if (/\b(?:spawn|execFile)\s*\(/.test(text) && !text.includes("mediaProcessEnv")) {
    report(
      "media-process-env",
      file,
      "Direct spawn/execFile in @hypit/render-local must pass mediaProcessEnv() or delegate to runBoundedMediaProcess.",
    );
  }
}

// 6. Single sRGB transfer function authority in @hypit/media (no duplicate JS implementations elsewhere).
const allPkgSrc = walkTsFiles(join(repoRoot, "packages")).filter(
  f => !relative(repoRoot, f).replaceAll("\\", "/").startsWith("packages/media/src/"),
);
checkRegexForbidden(
  "single-srgb-authority",
  allPkgSrc,
  /\bfunction\s+(?:srgbToLinear(?:Scalar)?|linearToSrgb(?:Scalar)?)\s*\(/,
  m => `Duplicate sRGB transfer helper "${m}" — import from @hypit/media instead.`,
);

// 7. Zero audio filter regex sniffing or opaque `data.animated` snooping in @hypit/nle.
checkRegexForbidden(
  "nle-no-opaque-snooping",
  walkTsFiles(join(repoRoot, "packages", "nle", "src")),
  /\bSIMPLE_VOLUME_FILTER\b|\.data\s+as\s*\{[^}]*\banimated\b/,
  m => `Forbidden opaque operator snooping in @hypit/nle ("${m.slice(0, 60)}"). Use declarative IR fields (staticGain / animatedStages).`,
);

// 8. Every DIMENSION_CATALOG entry in scripts/verify-render.mjs must map to a modular dimension file under
//    scripts/verify-render/<file> whose exported DIMENSION.checks all have `shouldRunCheck(...)` & `recordResult(...)`.
const verifyPath = join(repoRoot, "scripts", "verify-render.mjs");
const verifySrc = readFileSync(verifyPath, "utf8");
const catalogMatch = /const DIMENSION_CATALOG = \[([\s\S]*?)\n\];/u.exec(verifySrc);
if (catalogMatch === null) {
  report("verify-matrix-complete", verifyPath, "Could not locate DIMENSION_CATALOG in scripts/verify-render.mjs.");
} else {
  const dimFiles = [...catalogMatch[1].matchAll(/file:\s*"([^"]+)"/gu)].map(m => m[1]);
  if (dimFiles.length === 0) {
    report("verify-matrix-complete", verifyPath, "DIMENSION_CATALOG declares zero dimension modules.");
  }
  for (const fileName of dimFiles) {
    const dimPath = join(repoRoot, "scripts", "verify-render", fileName);
    let dimSrc;
    try {
      dimSrc = readFileSync(dimPath, "utf8");
    } catch {
      report("verify-matrix-complete", verifyPath, `Missing dimension module scripts/verify-render/${fileName}.`);
      continue;
    }
    const idMatch = /export const DIMENSION = \{[\s\S]*?id:\s*"([^"]+)"[\s\S]*?checks:\s*\[([\s\S]*?)\]/u.exec(dimSrc);
    if (idMatch === null) {
      report("verify-matrix-complete", dimPath, `Dimension module must export DIMENSION with id and checks[].`);
      continue;
    }
    const dimId = idMatch[1];
    const checks = [...idMatch[2].matchAll(/"([^"]+)"/gu)].map(m => m[1]);
    if (checks.length === 0) {
      report("verify-matrix-complete", dimPath, `Dimension "${dimId}" declares zero checks.`);
    }
    for (const checkId of checks) {
      if (!dimSrc.includes(`shouldRunCheck("${dimId}", "${checkId}")`)) {
        report("verify-matrix-complete", dimPath, `Check "${dimId}.${checkId}" has no shouldRunCheck("${dimId}", "${checkId}") block.`);
      }
      if (!dimSrc.includes(`recordResult("${dimId}.${checkId}"`)) {
        report("verify-matrix-complete", dimPath, `Check "${dimId}.${checkId}" does not record a summary entry via recordResult("${dimId}.${checkId}", ...).`);
      }
    }
  }
}

// 9. M1c Unified Pack / Shelf / Asset / Two-Layer Parameter Tree zero-ghost-code guards.
checkRegexForbidden(
  "m1c-no-obsolete-font-or-package-asset",
  [
    ...walkTsFiles(join(repoRoot, "packages", "project", "src")),
    ...walkTsFiles(join(repoRoot, "packages", "nle", "src")),
  ],
  /\b(?:packageAsset|openPackageFile|SdkPreview|catalogPreviewTypes|assertCatalogPreview|importNodeProjectFont|observeNodeProjectFonts|readProjectFontSource|enumerateNleParameterAssetPaths|groupKeysForRecord|SdkSpecShared|resolveTextFont)\b|@fontsource\//,
  m => `Forbidden erased M1c font/asset/parameter symbol "${m}".`,
);
checkRegexForbidden(
  "m1c-no-obsolete-pack-or-shelf-api",
  [
    ...walkTsFiles(join(repoRoot, "packages", "media", "src")),
    ...walkTsFiles(join(repoRoot, "packages", "application", "src")),
    ...walkTsFiles(join(repoRoot, "src")),
  ],
  /\b(?:adoptPackAsset|prepareCard|classifyPackAssetFile|extractSvmlPackReferences|registryUrl|boxArt)\b|\/api\/packs\/prepare-card\b/,
  m => `Forbidden erased M1c Pack/Shelf symbol "${m}".`,
);
checkRegexForbidden(
  "m1c-application-product-agnostic-no-shelf",
  walkTsFiles(join(repoRoot, "packages", "application", "src")),
  /\b(?:ApplicationShelfService|openNodeApplicationShelf|ShelfCard|ShelfSnapshot|ShelfProjection)\b|\/api\/shelf\b/,
  m => `Forbidden NLE Shelf concept "${m}" inside product-agnostic @hypit/application. Shelf belongs in @hypit/nle.`,
);
checkRegexForbidden(
  "m1c-no-obsolete-studio-bin-or-font",
  walkTsFiles(join(repoRoot, "packages", "studio", "src")),
  /\b(?:applyLutAssetInSession|readyCardToDragActivation|mergePackSubcategories|preparePackCard|adoptPackComponent|isProductionOnly|readProjectFontSource)\b/,
  m => `Forbidden erased M1c Studio symbol "${m}".`,
);

// 10. HB-1 Host Bridge v1 purity, product-agnostic ApplicationHost, and zero-ghost-code guards.
checkRegexForbidden(
  "hb1-project-pure-no-ui-pack-cdn",
  walkTsFiles(join(repoRoot, "packages", "project", "src")),
  /\b(?:ProjectWorkspaceMode|defaultProjectWorkspaceMode|ProjectCanonicalFiles|canonicalFiles|observeNodeCanonicalFiles|notifyFeedbackChanged|corePackId|reservedPackNamespaces|assertRemotePackId|isValidRemotePackId|copyPackComponentIntoProject|adoptPackComponent|createCdnChannelSyncer|CdnChannelName)\b|"feedback\.changed"/,
  m => `Forbidden UI/Pack/CDN or asymmetric feedback symbol "${m}" inside pure @hypit/project.`,
);
checkRegexForbidden(
  "hb1-application-pure-and-no-legacy-tracks",
  walkTsFiles(join(repoRoot, "packages", "application", "src")),
  /\b(?:AgentHandoff\w*|ApplicationHandoffError|retainWhenDisconnected)\b|\/api\/application\/(?:handoffs|events)\b|project\.feedback\.changed|hypit\.(?:nle|canvas)-studio/,
  m => `Forbidden erased HB-1 track or concrete product hardcoding "${m}" inside @hypit/application.`,
);
checkRegexForbidden(
  "hb1-no-erased-legacy-identifiers",
  [
    ...walkTsFiles(join(repoRoot, "packages")),
    ...walkTsFiles(join(repoRoot, "src")),
  ],
  /\b(?:HYPIT_DESKTOP_MANAGED_HOST|studio_handoff|resolveExistingProject)\b|studio\.handoff|project-not-registered|managed-project-unregister|external-project-trash/,
  m => `Forbidden erased HB-1 legacy identifier "${m}".`,
);

// 11. HB-2 SurfaceRegistry decoupling, hypit.surface.v1 isomorphism, and zero legacy focus/desktop/window.open hacks.
checkRegexForbidden(
  "hb2-no-legacy-surface-focus-or-desktop-bridge",
  [
    ...walkTsFiles(join(repoRoot, "packages")),
    ...walkTsFiles(join(repoRoot, "src")),
  ],
  /\b(?:hypitDesktop|HypitDesktopBridge|getHypitDesktopBridge|focusProductSession|focusSurface|SurfaceContextAnchors)\b|\/sessions\/[^/\s"'`]+\/focus\b/,
  m => `Forbidden erased HB-2 legacy surface focus or desktop bridge symbol "${m}". Use SurfaceRegistry over WS and hypit.surface.v1.`,
);
checkRegexForbidden(
  "hb2-studio-no-window-open",
  walkTsFiles(join(repoRoot, "packages", "studio", "src", "browser")),
  /\bwindow\.open\s*\(/,
  m => `Forbidden JS "${m}" in Studio browser code. Use standard <a target="_blank" rel="noopener noreferrer"> (or openExternalUrl) instead.`,
);

if (violations.length > 0) {
  console.error(`check:arch FAILED with ${violations.length} violation(s):\n`);
  for (const v of violations) {
    const loc = v.line === undefined ? v.file : `${v.file}:${v.line}`;
    console.error(`  [${v.rule}] ${loc}: ${v.message}`);
  }
  process.exit(1);
}

console.log(
  `check:arch PASSED (11 architecture invariants verified across ${CORE_PACKAGES.length} core packages + fine packages + browser runtime + render-local + application + studio).`,
);
