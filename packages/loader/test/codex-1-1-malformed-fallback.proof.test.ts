import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadNodePackageSelection } from "@hypit/loader/node";

async function assertMalformedProjectManifestRejects(
  manifest: string,
  isExpectedError: (error: unknown) => boolean,
  packageDirectory = "node_modules",
  beforeResolve?: (candidate: string) => Promise<void>,
  afterResolve?: (candidate: string) => Promise<void>,
): Promise<void> {
  const project = await mkdtemp(join(tmpdir(), "hypit-codex-1-1-project-"));
  const distribution = await mkdtemp(join(tmpdir(), "hypit-codex-1-1-dist-"));
  try {
    const brokenDir = join(project, packageDirectory, "example-cards");
    await mkdir(brokenDir, { recursive: true });
    await writeFile(join(brokenDir, "package.json"), manifest, "utf8");

    const distDir = join(distribution, "node_modules", "example-cards");
    await mkdir(distDir, { recursive: true });
    await writeFile(join(distDir, "package.json"), JSON.stringify({
      name: "example-cards",
      version: "1.0.0",
      type: "module",
      exports: "./activation.mjs",
      hypit: { activation: "./activation.mjs" },
    }), "utf8");
    await writeFile(join(distDir, "activation.mjs"), `export default {
      format: "hypit.package@1",
      facets: [{ abi: "example.cards@1", offers: ["cards"] }]
    };\n`, "utf8");

    await beforeResolve?.(brokenDir);
    try {
      await assert.rejects(
        () => loadNodePackageSelection(["example-cards"], project, { fallbackRoots: [distribution] }),
        isExpectedError,
      );
    } finally {
      await afterResolve?.(brokenDir);
    }
  } finally {
    await rm(project, { recursive: true, force: true });
    await rm(distribution, { recursive: true, force: true });
  }
}

test("loadNodePackageSelection reports a malformed project package instead of falling back to Distribution", async () => {
  await assertMalformedProjectManifestRejects("{ malformed json", (error) => error instanceof SyntaxError);
});

test("loadNodePackageSelection rejects a project manifest that is not an object", async () => {
  await assertMalformedProjectManifestRejects("[]", (error) => error instanceof Error && /must be an object/u.test(error.message));
});

test("loadNodePackageSelection rejects a project manifest without a package name", async () => {
  await assertMalformedProjectManifestRejects("{}", (error) => error instanceof Error && /\.name must be a non-empty string/u.test(error.message));
});

test("loadNodePackageSelection rejects a malformed package in the conventional project packages directory", async () => {
  await assertMalformedProjectManifestRejects(
    "{}",
    (error) => error instanceof Error && /\.name must be a non-empty string/u.test(error.message),
    "packages",
  );
});

test("loadNodePackageSelection reports an unreadable project manifest", async (context) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    context.skip("directory permission bits are not enforced for this platform or user");
    return;
  }
  await assertMalformedProjectManifestRejects(
    JSON.stringify({ name: "example-cards", version: "1.0.0" }),
    (error) => error instanceof Error && "code" in error && error.code === "EACCES",
    "node_modules",
    async (candidate) => chmod(candidate, 0),
    async (candidate) => chmod(candidate, 0o700),
  );
});

test("loadNodePackageSelection reports an unreadable service package manifest", async (context) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    context.skip("directory permission bits are not enforced for this platform or user");
    return;
  }
  await assertMalformedProjectManifestRejects(
    JSON.stringify({ name: "example-cards", version: "1.0.0" }),
    (error) => error instanceof Error && "code" in error && error.code === "EACCES",
    "services",
    async (candidate) => chmod(candidate, 0),
    async (candidate) => chmod(candidate, 0o700),
  );
});

test("loadNodePackageSelection reports an unreadable project services directory", async (context) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    context.skip("directory permission bits are not enforced for this platform or user");
    return;
  }
  await assertMalformedProjectManifestRejects(
    JSON.stringify({ name: "example-cards", version: "1.0.0" }),
    (error) => error instanceof Error && "code" in error && error.code === "EACCES",
    "services",
    async (candidate) => chmod(join(candidate, ".."), 0),
    async (candidate) => chmod(join(candidate, ".."), 0o700),
  );
});
