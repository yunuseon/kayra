import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { InfrastructureJobRequest } from "../../src/contracts/infrastructure-job.ts";
import { openInfrastructureJobs, type RunnerPolicy } from "../../src/server/infrastructure-runner/job-store.ts";
import type { Result } from "../../src/lib/result.ts";

const policy = {
  fleet: "fleet-lab",
  grants: [
    { principal: "operator", server: "box", actions: ["plan", "setup", "review-setup"] },
    { principal: "preview", server: "box", actions: ["plan"] },
    { principal: "reviewer", server: "box", actions: ["review-setup", "inspect", "interrupt", "resolve-hold"] },
    { principal: "worker-a", server: "box", actions: ["execute"] },
    { principal: "worker-b", server: "box", actions: ["execute"] },
  ],
} as const satisfies RunnerPolicy;

// eslint-disable-next-line functional/prefer-immutable-types -- register test-owned database cleanup
const directoryFor = (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "kayra-runner-db-"));
  t.after(() => { rmSync(directory, { recursive: true, force: true }); });
  return join(directory, "jobs.sqlite");
};
const request = (operation: "plan" | "setup" = "setup") => Object.freeze({
  version: 1, requestId: randomUUID(), operation, server: "box",
  fleetCommit: "a".repeat(40), engine: Object.freeze({ kind: "release", version: "0.26.1", sha256: "b".repeat(64) }),
} as const satisfies InfrastructureJobRequest);
const approval = (job: InfrastructureJobRequest) => Object.freeze({
  fleet: policy.fleet, request: job, requestedBy: "operator", by: "reviewer", at: 100, expiresAt: 150,
});
const value = <T>(result: Result<T, string>) => {
  assert.ok(result.ok, result.ok ? undefined : result.error);
  return result.value;
};

test("opening absent state fails closed and initialization is explicit", (t) => {
  const path = directoryFor(t);
  assert.throws(() => openInfrastructureJobs(path, policy), /ENOENT/);
  const created = openInfrastructureJobs(path, policy, () => 110, "initialize");
  created.close();
  assert.throws(() => openInfrastructureJobs(path, policy, () => 110, "initialize"), /EEXIST/);
  chmodSync(path, 0o644);
  assert.throws(() => openInfrastructureJobs(path, policy), /must be private/);
});

test("setup requires a different authorized reviewer and binds every request field", (t) => {
  const store = openInfrastructureJobs(directoryFor(t), policy, () => 110, "initialize");
  t.after(store.close);
  const job = request();
  const proof = approval(job);
  assert.equal(store.submit("preview", job, proof).ok, false);
  assert.equal(store.submit("operator", job).ok, false);
  assert.equal(store.submit("operator", job, { ...proof, by: "operator" }).ok, false);
  assert.equal(store.submit("operator", job, { ...proof, fleet: "other-fleet" }).ok, false);
  assert.equal(store.submit("operator", job, { ...proof, request: { ...job, engine: { kind: "source", commit: "c".repeat(40) } } }).ok, false);
  assert.equal(store.submit("operator", job, { ...proof, expiresAt: 110 }).ok, false);
  const admitted = value(store.submit("operator", job, proof));
  assert.deepEqual(admitted.approval, { by: "reviewer", at: 100 });
  assert.equal(value(store.submit("operator", job)).jobId, admitted.jobId);
  assert.equal(store.lookup("preview", job.requestId).ok, false);
  assert.equal(value(store.lookup("reviewer", job.requestId)).jobId, admitted.jobId);
  assert.equal(store.submit("operator", { ...job, fleetCommit: "e".repeat(40) }).ok, false);
});

test("an interrupted setup keeps its receipt and holds the target until an authorized inspection is recorded", (t) => {
  const path = directoryFor(t);
  const job = request();
  const first = openInfrastructureJobs(path, policy, () => 110, "initialize");
  const admitted = value(first.submit("operator", job, approval(job)));
  const running = value(first.start("worker-a", admitted.jobId));
  assert.equal(first.start("worker-b", admitted.jobId).ok, false);
  assert.deepEqual(first.submit("preview", request("plan")), { ok: false, error: "target already has an active job" });
  assert.equal(first.complete("worker-b", admitted.jobId, 0).ok, false);
  first.close();

  const reopened = openInfrastructureJobs(path, policy, () => 200);
  t.after(reopened.close);
  assert.equal(value(reopened.submit("operator", job, approval(job))).state, "running");
  assert.equal(reopened.interrupt("operator", admitted.jobId, "worker-a", "lost-worker").ok, false);
  assert.equal(reopened.interrupt("reviewer", admitted.jobId, "worker-b", "lost-worker").ok, false);
  const stopped = value(reopened.interrupt("reviewer", admitted.jobId, "worker-a", "runner:worker-stopped"));
  assert.deepEqual(stopped, { ...running, state: "interrupted", finishedAt: 200 });
  assert.equal(value(reopened.submit("operator", job)).state, "interrupted");
  assert.equal(reopened.complete("worker-a", admitted.jobId, 0).ok, false);
  const next = request();
  const currentApproval = { ...approval(next), at: 200, expiresAt: 300 };
  assert.deepEqual(reopened.submit("operator", next, currentApproval), { ok: false, error: "target held pending inspection" });
  const plan = value(reopened.submit("preview", request("plan")));
  value(reopened.start("worker-b", plan.jobId));
  value(reopened.complete("worker-b", plan.jobId, 0));
  assert.equal(reopened.resolveHold("operator", admitted.jobId, "inspection:42").ok, false);
  value(reopened.resolveHold("reviewer", admitted.jobId, "inspection:42"));
  assert.equal(reopened.resolveHold("reviewer", admitted.jobId, "inspection:42").ok, false);
  assert.deepEqual(value(reopened.history("reviewer", job.requestId)).map((event) => [event.action, event.actor, event.evidence]),
    [["interrupted", "reviewer", "runner:worker-stopped"], ["hold-resolved", "reviewer", "inspection:42"]]);
  assert.equal(value(reopened.lookup("operator", job.requestId)).state, "interrupted");
  assert.equal(value(reopened.submit("operator", next, currentApproval)).state, "accepted");
  assert.throws(() => openInfrastructureJobs(path, { ...policy, fleet: "other-fleet" }), /belongs to another fleet/);
});

test("expired unstarted approval releases capacity, while a failed setup requires review", (t) => {
  const path = directoryFor(t);
  const earlier = openInfrastructureJobs(path, policy, () => 110, "initialize");
  const first = request();
  const accepted = value(earlier.submit("operator", first, approval(first)));
  earlier.close();

  const later = openInfrastructureJobs(path, policy, () => 150);
  t.after(later.close);
  assert.equal(later.start("worker-a", accepted.jobId).ok, false);
  assert.equal(value(later.lookup("operator", first.requestId)).startedAt, null);
  const next = request();
  const proof = { ...approval(next), expiresAt: 250 };
  const admitted = value(later.submit("operator", next, proof));
  value(later.start("worker-a", admitted.jobId));
  value(later.complete("worker-a", admitted.jobId, 2));
  const third = request();
  assert.deepEqual(later.submit("operator", third, { ...proof, request: third }), { ok: false, error: "target held pending inspection" });
});

test("revoking a reviewer after admission prevents a worker from starting the job", (t) => {
  const path = directoryFor(t);
  const earlier = openInfrastructureJobs(path, policy, () => 110, "initialize");
  const job = request();
  const admitted = value(earlier.submit("operator", job, approval(job)));
  earlier.close();

  const later = openInfrastructureJobs(path, { ...policy,
    grants: policy.grants.filter((grant) => grant.principal !== "reviewer"),
  }, () => 120);
  t.after(later.close);
  assert.equal(later.start("worker-a", admitted.jobId).ok, false);
  assert.equal(value(later.lookup("operator", job.requestId)).startedAt, null);
  assert.equal(value(later.submit("preview", request("plan"))).state, "accepted");
});

test("two worker processes racing for the same job receive exactly one execution grant", async (t) => {
  const path = directoryFor(t);
  const store = openInfrastructureJobs(path, policy, () => 110, "initialize");
  t.after(store.close);
  const job = value(store.submit("preview", request("plan")));
  const moduleUrl = new URL("../../src/server/infrastructure-runner/job-store.ts", import.meta.url).href;
  const script = `
    import { openInfrastructureJobs } from ${JSON.stringify(moduleUrl)};
    const store = openInfrastructureJobs(process.argv[1], JSON.parse(process.argv[2]), () => 120);
    const result = store.start(process.argv[3], process.argv[4]);
    console.log(JSON.stringify(result));
    store.close();
  `;
  const run = promisify(execFile);
  const results = await Promise.all(["worker-a", "worker-b"].map((worker) => run(process.execPath,
    ["--input-type=module", "-e", script, path, JSON.stringify(policy), worker, job.jobId])));
  assert.equal(results.filter(({ stdout }) => stdout.startsWith('{"ok":true')).length, 1);
  assert.equal(results.filter(({ stdout }) => stdout.startsWith('{"ok":false')).length, 1);
  assert.equal(value(store.lookup("preview", job.request.requestId)).state, "running");
});
