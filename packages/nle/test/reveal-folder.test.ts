import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { revealFileInFolderSpawnSpec } from "../src/session/node-adapter.js";

describe("revealFileInFolderSpawnSpec", () => {
  it("normalizes Windows paths and uses verbatim /select argument when file exists", () => {
    const spec = revealFileInFolderSpawnSpec(
      "D:/hypit-projects/Night Diver/exports/Night Diver.mp4",
      true,
      "win32",
    );
    assert.deepEqual(spec, {
      command: "explorer.exe",
      args: ['/select,"D:\\hypit-projects\\Night Diver\\exports\\Night Diver.mp4"'],
      windowsVerbatimArguments: true,
    });
  });

  it("opens the parent folder on Windows when the file does not exist", () => {
    const spec = revealFileInFolderSpawnSpec(
      "D:/hypit-projects/Blahaj-MAD/exports/Night-Diver.mp4",
      false,
      "win32",
    );
    assert.deepEqual(spec, {
      command: "explorer.exe",
      args: ["D:\\hypit-projects\\Blahaj-MAD\\exports"],
    });
  });

  it("reveals with open -R on macOS and opens parent folder on Linux", () => {
    assert.deepEqual(
      revealFileInFolderSpawnSpec("/tmp/project/exports/out.mp4", true, "darwin"),
      { command: "open", args: ["-R", "/tmp/project/exports/out.mp4"] },
    );
    assert.deepEqual(
      revealFileInFolderSpawnSpec("/tmp/project/exports/out.mp4", false, "darwin"),
      { command: "open", args: ["/tmp/project/exports"] },
    );
    assert.deepEqual(
      revealFileInFolderSpawnSpec("/tmp/project/exports/out.mp4", true, "linux"),
      { command: "xdg-open", args: ["/tmp/project/exports"] },
    );
  });
});
