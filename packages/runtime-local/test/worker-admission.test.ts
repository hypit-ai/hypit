import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defineBuild } from "@hypit/kernel";
import { createGreetingBuild } from "../../kernel/test/greeting-fixture.js";
import { openLocalRuntimeHost } from "../src/host.js";

test("a coordinator retiring between preflight and prepare cannot strand a submission", async () => {
  const root = await mkdtemp(join(tmpdir(), "hypit-admission-"));
  const profile = join(root, "runtime.json");
  const dataRoot = join(root, "state");
  const observed = join(root, "observed");
  await writeFile(profile, JSON.stringify({ format: "hypit.runtime-local@1", dataRoot }));
  const program = join(root, "worker.cjs");
  await writeFile(program, `
    const fs = require('node:fs');
    const { DatabaseSync } = require('node:sqlite');
    const ready = process.argv[process.argv.indexOf('--ready-file')+1];
    const owner = process.argv[process.argv.indexOf('--worker-owner')+1];
    const db = new DatabaseSync(require('node:path').join(ready,'..','..','runtime.sqlite'), {readOnly:true});
    const count = db.prepare('SELECT count(*) AS n FROM hypit_submissions').get().n;
    db.close();
    fs.writeFileSync(process.argv[2], String(count));
    fs.writeFileSync(ready, owner);
    setTimeout(() => process.exit(0), 15000);
  `);
  const host = await openLocalRuntimeHost(profile, {
    packageRoot: fileURLToPath(new URL("../../../", import.meta.url)),
    workerLaunch: { command: process.execPath, args: [program, observed] },
  });
  const runtime = await host.createRuntime();
  const ctl = await host.controller();
  try {
    await host.ensureExecution({ maxWaitMs: 30_000 });
    assert.equal(await readFile(observed, "utf8"), "0");
    // Reproduce the interval between the CLI startup check and durable submission.
    await ctl.worker.down();
    const greeting = createGreetingBuild();
    const authored = new Set(greeting.program.records.map((item) => item.id));
    await runtime.build({
      id: "bld_20260913T120000000Z_0000000001",
      definition: defineBuild({ program: greeting.program,
        initialRecords: greeting.records.filter((item) => !authored.has(item.id)),
        plan: greeting.plan, targets: greeting.targets }),
      catalog: { source: { path: join(root, "main.svml") },
        publishedOutputs: [{ name: "document", ref: { kind: "logical-output", id: "document" } }] },
      result: { repository: { root, path: "results" } },
    });
    assert.equal(await readFile(observed, "utf8"), "1", "a replacement must see the durable submission");
    assert.equal((await ctl.worker.status()).state, "running");
  } finally {
    await ctl.worker.down();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
