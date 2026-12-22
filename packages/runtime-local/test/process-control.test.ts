import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { processRunnable, stopProcessTree } from "../src/process-control.js";

test("a process-group permission error still tries the owned process", { skip: process.platform === "win32" }, async (t) => {
  const targets: number[] = [];
  t.mock.method(process, "kill", (target: number, signal?: NodeJS.Signals | number) => {
    if (signal === 0) return true;
    targets.push(target);
    if (target < 0) throw Object.assign(new Error("group signal denied"), { code: "EPERM" });
    return true;
  });
  assert.equal(await stopProcessTree(4242), "sent");
  assert.deepEqual(targets, [-4242, 4242]);
});

test("a Linux zombie is not a runnable process", (t) => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  t.after(() => Object.defineProperty(process, "platform", { value: platform, configurable: true }));
  t.mock.method(process, "kill", () => true);
  let state = "Z";
  t.mock.method(fs, "readFileSync", () => `4242 (a worker whose name has ) in it) ${state} 0 0`);

  assert.equal(processRunnable(4242), false);
  state = "R";
  assert.equal(processRunnable(4242), true);
});
