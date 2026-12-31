import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { findPrivateText } from "../dist/packs/text.js";
import manifest from "../package.json" with { type: "json" };

// npm, the MCP plugin and its source archive share the same explicit file list.
export const skillEntries = {};
for (const path of manifest.files) {
  if (path !== "skills" && !path.startsWith("skills/")) continue;
  const file = join(import.meta.dirname, "..", path);
  if (await realpath(file) !== file || !(await stat(file)).isFile()) {
    throw new Error(`Expected a regular Skill file at ${path}`);
  }
  const bytes = await readFile(file);
  const [issue] = findPrivateText(bytes.toString("utf8"));
  if (issue) throw new Error(`Possible credential or personal path in ${path} at line ${issue.line}`);
  skillEntries[path] = bytes;
}
if (!skillEntries["skills/hypit/SKILL.md"]) throw new Error("The public Hypit Skill is missing.");
