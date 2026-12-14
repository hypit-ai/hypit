import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  REVIEW_COMMENT_RESOLVE_COMMAND,
  buildReviewCommentsListCommand,
} from "../src/browser/nle/review-model.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("review copy prompt CLI commands", () => {
  it("builds a scoped hypit comments list command without exposing filesystem paths", () => {
    assert.equal(
      buildReviewCommentsListCommand("timeline.svml", "main"),
      "hypit comments list --status open --document timeline.svml --composition main --json",
    );
    assert.equal(
      buildReviewCommentsListCommand("cuts/alt cut.svml", "intro scene"),
      'hypit comments list --status open --document "cuts/alt cut.svml" --composition "intro scene" --json',
    );
    assert.equal(
      buildReviewCommentsListCommand("", "main"),
      "hypit comments list --status open --composition main --json",
    );
    assert.equal(REVIEW_COMMENT_RESOLVE_COMMAND, "hypit comments resolve <comment-id>");
  });

  it("uses CLI command placeholders instead of file paths across all NLE locales", async () => {
    const localesDir = resolve(here, "../src/browser/shared/locales/nle");
    const localeFiles = readdirSync(localesDir).filter(name => name.endsWith(".ts") && name !== "index.ts");
    assert.ok(localeFiles.length >= 9, `Expected all NLE locales, found ${localeFiles.length}`);

    for (const file of localeFiles) {
      const mod = await import(pathToFileURL(resolve(localesDir, file)).href) as {
        readonly default?: Record<string, string>;
        readonly nleEn?: Record<string, string>;
      };
      const messages = mod.default ?? mod.nleEn;
      const template = messages?.["review.agentPrompt"];
      assert.ok(typeof template === "string" && template.length > 0, `Missing review.agentPrompt in ${file}`);
      assert.ok(template.includes("{listCommand}"), `${file} should include {listCommand}`);
      assert.ok(template.includes("{resolveCommand}"), `${file} should include {resolveCommand}`);
      assert.ok(template.includes("{composition}"), `${file} should include {composition}`);
      assert.ok(!template.includes("{path}"), `${file} must not expose {path}`);
      assert.ok(!template.includes("comments.json"), `${file} must not expose comments.json`);
    }
  });

  it("does not expose commentsFile in NLE protocol or ReviewPanel", () => {
    const protocolSource = readFileSync(resolve(here, "../../nle/src/session/protocol.ts"), "utf8");
    const hostSource = readFileSync(resolve(here, "../../nle/src/session/host.ts"), "utf8");
    const panelSource = readFileSync(resolve(here, "../src/browser/nle/ReviewPanel.tsx"), "utf8");
    assert.ok(!protocolSource.includes("commentsFile"));
    assert.ok(!hostSource.includes("commentsFile"));
    assert.ok(!panelSource.includes("commentsFile"));
  });
});
