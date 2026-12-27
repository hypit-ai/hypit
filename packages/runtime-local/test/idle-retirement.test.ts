import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { statePath } from "../src/config.js";
import { superviseBuilds } from "../src/supervisor.js";
import { ensureRuntimeProcess, markRuntimeProcessReady } from "../src/worker-process.js";

type Fixture = {
  root: string;
  dir: string;
  profile: string;
  db: DatabaseSync;
  alive(): Promise<void>;
  exited(): Promise<void>;
};

async function exercise(timeout: string, run: (worker: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "hypit-retirement-"));
  const dir = join(root, "worker");
  const profile = join(root, "runtime.json");
  const readyFile = join(dir, "ready");
  const pidFile = join(dir, "worker.json");
  const owner = "test-owner";
  const previous = process.env.HYPIT_WORKER_IDLE_MS;
  const abort = new AbortController();
  let supervision: Promise<void> | undefined;
  let db: DatabaseSync | undefined;
  let done = false;
  try {
    await mkdir(dir);
    await writeFile(profile, JSON.stringify({ format: "hypit.runtime-local@1", dataRoot: root, credentials: {}, endpoints: {}, bindings: {} }));
    await writeFile(pidFile, JSON.stringify({ owner, pid: process.pid, profile, startedAt: Date.now() }));
    process.env.HYPIT_WORKER_IDLE_MS = timeout;
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    supervision = superviseBuilds({
      profile, dataRoot: root, readyFile, owner, launch: { command: "must-not-launch", args: [] }, signal: abort.signal,
      ready: async () => { await markRuntimeProcessReady(readyFile, owner); ready(); },
    }).then(() => { done = true; });
    await Promise.race([started, supervision]);
    db = new DatabaseSync(statePath(root));
    await run({ root, dir, profile, db,
      alive: async () => {
        assert.equal(done, false);
        await access(pidFile);
        await access(readyFile);
      },
      exited: async () => {
        const until = Date.now() + 10_000;
        while (!done && Date.now() < until) await pause(20);
        assert.equal(done, true, "idle coordinator did not retire");
        for (const name of [pidFile, readyFile, join(dir, "launch.lock")]) await assert.rejects(access(name), { code: "ENOENT" });
      },
    });
  } finally {
    abort.abort();
    await supervision;
    db?.close();
    if (previous === undefined) delete process.env.HYPIT_WORKER_IDLE_MS;
    else process.env.HYPIT_WORKER_IDLE_MS = previous;
    await rm(root, { recursive: true, force: true });
  }
}

test("an empty worker retires by itself, without a signal", async () => {
  await exercise("160", async ({ exited }) => await exited());
});

test("pending submissions, sleeping executions, commands and operations prevent idle retirement", async () => {
  await exercise("130", async ({ db, alive, exited }) => {
    for (const [table, values] of [
      ["hypit_submissions", "VALUES ('a','[]','{}',NULL,1)"],
      ["hypit_executions", "(build_id, execution_packages_json, result_location_json, created_at, started_at, wake_at) VALUES ('b','[]','{}',1,2,9999999999999)"],
      ["hypit_capacity", "VALUES ('a','c','[]',1,'operation')"],
      ["hypit_operations", "VALUES ('op','a','c','e','pending',NULL)"],
      ["hypit_resource_waits", "VALUES ('a','c','r','[]')"],
      ["hypit_command_executions", "VALUES ('a','c','started',NULL,NULL)"],
    ]) {
      db.exec(`INSERT INTO ${table} ${values}`);
      await pause(350);
      await alive();
      db.exec(`DELETE FROM ${table}`);
    }
    await exited();
  });
});

test("launch contention and a freshly reused worker postpone retirement", async () => {
  await exercise("450", async ({ dir, root, profile, alive, exited }) => {
    const lock = join(dir, "launch.lock");
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    await pause(670);
    await alive();
    await rm(lock);
    await ensureRuntimeProcess(profile, root, { command: "must-not-launch", args: [] });
    await pause(200);
    await alive();
    await exited();
  });
});

test("the wrong owner or a disabled deadline cannot retire a worker", async () => {
  await exercise("140", async ({ dir, alive }) => {
    const file = join(dir, "worker.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), owner: "replacement" }));
    await pause(410);
    await alive();
  });
  await exercise("0", async ({ alive }) => {
    await pause(500);
    await alive();
  });
});

test("an unlinked temporary project leaves no idle coordinator", { skip: process.platform === "win32" }, async () => {
  await exercise("360", async ({ root, alive, exited }) => {
    await pause(100);
    await alive();
    await rm(root, { recursive: true, force: true });
    await exited();
  });
});
