import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { InfrastructureJobRequest } from "../../src/contracts/infrastructure-job.ts";
import { forgejo, providerSchema } from "../../src/runner/forgejo.ts";
import { releaseAbandoned, resultSchema, sweep, taskCounts, watch } from "../../src/runner/watch.ts";
import { preview, work, workerSchema } from "../../src/runner/worker.ts";
import { openInfrastructureJobs } from "../../src/server/infrastructure-runner/job-store.ts";

const first = "583c3682-2f09-4c50-8fa4-956380cbd501";
const second = "0d6c9f1b-6a3c-4b0e-9d0a-2b7f1f0f7a10";
const request = Object.freeze({
  version: 1, requestId: first, operation: "plan", server: "box",
  fleetCommit: "a".repeat(40), engine: Object.freeze({ kind: "source", commit: "b".repeat(40) }),
} as const satisfies InfrastructureJobRequest);
const provider = providerSchema.parse({
  url: "https://forge.example.test", owner: "fleet", repo: "lab", workflow: "plan.yml", ref: "refs/heads/main",
  commit: "c".repeat(40), lab: true,
});
type Run = Readonly<{ id: number; asked?: InfrastructureJobRequest; actor?: number; status?: string; commit?: string; workflow?: string }>;
const record = ({ id, asked = request, actor = 12, status = "running", commit = provider.commit, workflow = provider.workflow }: Run) => Object.freeze({
  id, index_in_repo: id, workflow_id: workflow, commit_sha: commit, trigger_event: "workflow_dispatch",
  trigger_user: { id: actor }, status,
  event_payload: JSON.stringify({ ref: provider.ref, workflow: ".forgejo/workflows/plan.yml", repository: { full_name: "fleet/lab" },
    inputs: { request_id: asked.requestId, request: JSON.stringify(asked) } }),
});

/** A Forgejo with these runs; `later` is how a run reads when it is asked for on its own. */
const serving = (runs: readonly Run[], later: readonly Run[] = runs) => forgejo(provider, "test-token", (path) => {
  const url = new URL(typeof path === "string" ? path : path instanceof URL ? path.href : path.url);
  const one = /\/runs\/(\d+)$/.exec(url.pathname)?.[1];
  const found = later.find((run) => String(run.id) === one);
  return Promise.resolve(one === undefined ? Response.json({ workflow_runs: runs.map(record) }) :
    found === undefined ? new Response(null, { status: 404 }) : Response.json(record(found)));
});

// eslint-disable-next-line functional/prefer-immutable-types -- register test-owned cleanup
const executor = (t: TestContext, exit = 0) => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-runner-watch-"));
  const results = join(dir, "results");
  mkdirSync(results, { mode: 0o755 });
  const config = workerSchema.parse({
    database: join(dir, "jobs.sqlite"), fleetDirectory: dir, kayraDirectory: dir, home: dir, results,
    kayraCommit: request.engine.commit, fleetCommit: request.fleetCommit, fleet: "lab", principal: "worker",
    grants: [{ principal: "forgejo:12", server: "box", actions: ["plan"] },
      { principal: "worker", server: "box", actions: ["execute", "interrupt", "inspect"] }],
  });
  const store = openInfrastructureJobs(config.database, { fleet: config.fleet, grants: config.grants, allowLabSource: true }, Date.now, "initialize");
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const plan = t.mock.fn((_config: unknown, asked: InfrastructureJobRequest) => {
    mkdirSync(join(dir, "logs"), { recursive: true });
    writeFileSync(join(dir, "logs", `${asked.requestId}.log`), "password: hunter2\n    17 ok · 13 changed · 12 skipped\n");
    return Promise.resolve(exit);
  });
  const stop = new AbortController();
  const look = (forge: ReturnType<typeof forgejo>) => sweep(forge, store, config, stop.signal,
    (run) => work(store, config, run, () => Promise.resolve(), plan));
  const result = (id: number) => resultSchema.parse(JSON.parse(readFileSync(join(results, `${String(id)}.json`), "utf8")));
  return Object.freeze({ dir, results, config, store, plan, stop, look, result });
};

test("the watcher finds a live run by itself, and publishes states and counts only", async (t) => {
  const box = executor(t);
  await box.look(serving([{ id: 45 }]));
  const result = box.result(45);
  assert.equal(result.state, "succeeded");
  assert.equal(result.requestId, first);
  assert.deepEqual(result.tasks, { ok: 17, changed: 13, skipped: 12, rescued: 0, ignored: 0, failed: 0, unreachable: 0 });
  assert.doesNotMatch(readFileSync(join(box.results, "45.json"), "utf8"), /hunter2/);
  assert.equal(statSync(join(box.results, "45.json")).mode & 0o777, 0o644);
  await box.look(serving([{ id: 45 }]));
  await box.look(serving([{ id: 46 }]));
  assert.equal(box.plan.mock.callCount(), 1);
  assert.deepEqual({ ...box.result(46), runId: 45 }, result);
  const receipt = box.store.lookup("worker", first);
  assert.ok(receipt.ok && receipt.value.state === "succeeded");
});

test("a failed plan publishes its exit code", async (t) => {
  const box = executor(t, 2);
  await box.look(serving([{ id: 45 }]));
  assert.deepEqual([box.result(45).state, box.result(45).exitCode], ["failed", 2]);
});

test("runs outside the grant, the reviewed revision or the pinned workflow are refused before a claim", async (t) => {
  const box = executor(t);
  const unreviewed = { ...request, requestId: second, fleetCommit: "f".repeat(40) };
  await box.look(serving([{ id: 1, actor: 99 }, { id: 2, asked: unreviewed }, { id: 3, commit: "e".repeat(40) },
    { id: 4, asked: { ...request, server: "other" } }, { id: 5, asked: { ...request, operation: "setup" } }]));
  assert.deepEqual([1, 2, 3, 4, 5].map((id) => box.result(id).state), ["refused", "refused", "refused", "refused", "refused"]);
  assert.equal(box.result(1).requestId, null);
  assert.equal(box.plan.mock.callCount(), 0);
  assert.ok(!box.store.lookup("worker", first).ok && !box.store.lookup("worker", second).ok);
});

test("finished runs, other workflows, and runs cancelled before their turn are left alone", async (t) => {
  const box = executor(t);
  await box.look(serving([{ id: 1, status: "success" }, { id: 2, workflow: "other.yml" }]));
  await box.look(serving([{ id: 3 }], [{ id: 3, status: "cancelled" }]));
  assert.deepEqual([1, 2, 3].map((id) => existsSync(join(box.results, `${String(id)}.json`))), [false, false, false]);
  assert.equal(box.plan.mock.callCount(), 0);
});

test("a job left running by a dead executor becomes interrupted and is not run again", async (t) => {
  const box = executor(t);
  const accepted = box.store.submit("forgejo:12", request);
  assert.ok(accepted.ok && box.store.start("worker", accepted.value.jobId).ok);
  releaseAbandoned(box.store, box.config);
  await box.look(serving([{ id: 45 }]));
  assert.equal(box.result(45).state, "interrupted");
  assert.equal(box.plan.mock.callCount(), 0);
  await box.look(serving([{ id: 46, asked: { ...request, requestId: second } }]));
  assert.equal(box.result(46).state, "succeeded");
});

test("one watcher per database, and only with a results directory nobody else writes", async (t) => {
  const box = executor(t);
  const release = box.store.exclusive();
  await assert.rejects(watch(serving([]), box.store, box.config, 10, box.stop.signal), /Another watcher/);
  release();
  box.stop.abort();
  await watch(serving([]), box.store, box.config, 10, box.stop.signal);
  chmodSync(box.results, 0o777);
  await assert.rejects(box.look(serving([])), /writable by nobody else/);
});

test("stopping a plan ends its whole process group and reports no exit code", async (t) => {
  const box = executor(t);
  mkdirSync(join(box.dir, ".ssh"));
  writeFileSync(join(box.dir, ".ssh", "known_hosts"), "box ssh-ed25519 fixture\n");
  const entry = join(box.dir, "entry.mjs");
  const pidFile = join(box.dir, "pid");
  writeFileSync(entry, `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
    const child = spawn("sleep", ["60"]); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); setInterval(() => {}, 1000);`);
  const running = preview(box.config, request, entry, { output: "inherit", signal: box.stop.signal });
  while (!existsSync(pidFile) || readFileSync(pidFile, "utf8") === "") await sleep(20);
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  box.stop.abort();
  assert.equal(await running, null);
  await sleep(100);
  assert.throws(() => process.kill(grandchild, 0), /ESRCH/);
});

test("the counts are the last recap's", () => {
  assert.equal(taskCounts("nothing ran"), null);
  assert.equal(taskCounts("  1 ok · 0 changed\n  box: 3 ok · 2 changed · 1 failed\n")?.failed, 1);
});
