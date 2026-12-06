import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { forgejo, providerSchema } from "../../src/runner/forgejo.ts";
import { withVerifiedRelease } from "../../src/runner/release.ts";
import { work, workerSchema } from "../../src/runner/worker.ts";
import { openInfrastructureJobs } from "../../src/server/infrastructure-runner/job-store.ts";

const request = {
  version: 1, requestId: "583c3682-2f09-4c50-8fa4-956380cbd501", operation: "plan", server: "box",
  fleetCommit: "a".repeat(40), engine: { kind: "source", commit: "b".repeat(40) },
} as const;
const provider = providerSchema.parse({
  url: "https://forge.example.test", owner: "fleet", repo: "lab", workflow: "plan.yml", ref: "refs/tags/trusted",
  commit: "c".repeat(40), lab: true,
});
const record = {
  id: 45, index_in_repo: 17, workflow_id: provider.workflow, commit_sha: provider.commit,
  trigger_event: "workflow_dispatch", trigger_user: { id: 12 }, status: "success",
  event_payload: JSON.stringify({ ref: provider.ref, workflow: ".forgejo/workflows/plan.yml",
    repository: { full_name: "fleet/lab" }, inputs: { request_id: request.requestId, request: JSON.stringify(request) } }),
} as const;

test("Forgejo authenticates the workflow scope and correlates the original request", async (t) => {
  const fetcher = t.mock.fn<typeof fetch>((path, options) => {
    const endpoint = typeof path === "string" ? path : path instanceof URL ? path.href : path.url;
    const headers = new Headers(options?.headers);
    assert.equal(headers.get("authorization"), "token test-token");
    assert.equal(options?.redirect, "error");
    if (options.method === "POST") {
      assert.ok(typeof options.body === "string");
      assert.deepEqual(JSON.parse(options.body), { ref: provider.ref,
        inputs: { request_id: request.requestId, request: JSON.stringify(request) } });
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const result = endpoint.includes("?") ? { workflow_runs: [record] } : record;
    return Promise.resolve(Response.json(result));
  });
  const runner = forgejo(provider, "test-token", fetcher);
  await runner.submit(request);
  assert.equal((await runner.read(45)).actor, "forgejo:12");
  assert.deepEqual((await runner.status(request.requestId)).map((item) => item.url), ["https://forge.example.test/fleet/lab/actions/runs/17"]);
  assert.equal(fetcher.mock.callCount(), 3);
  assert.throws(() => forgejo({ ...provider, url: "http://forge.example.test" }, "test-token"), /requires HTTPS/);
  const tampered = forgejo(provider, "test-token", () => Promise.resolve(Response.json({ ...record, commit_sha: "e".repeat(40) })));
  await assert.rejects(tampered.read(45), /pinned workflow/);
  const unavailable = forgejo(provider, "test-token", () => Promise.reject(new Error("network")));
  await assert.rejects(unavailable.submit(request), /outcome is unknown/);
  await assert.rejects(runner.submit({ ...request, operation: "setup" }), /plan only/);
});

test("worker reads authenticated input and executes a stable plan at most once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-forgejo-worker-"));
  const config = workerSchema.parse({
    database: join(dir, "jobs.sqlite"), fleetDirectory: dir, kayraDirectory: dir, home: dir,
    kayraCommit: request.engine.commit, fleetCommit: request.fleetCommit, fleet: "lab", principal: "worker",
    grants: [{ principal: "forgejo:12", server: "box", actions: ["plan"] },
      { principal: "worker", server: "box", actions: ["execute", "interrupt"] }],
  });
  const store = openInfrastructureJobs(config.database, { fleet: config.fleet, grants: config.grants, allowLabSource: true },
    () => 100, "initialize");
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const run = { request, actor: "forgejo:12", id: 45 };
  const prepare = () => Promise.resolve();
  const execute = t.mock.fn(() => Promise.resolve(0));
  const result = await work(store, config, run, prepare, execute);
  assert.equal(result.state, "succeeded");
  assert.deepEqual(await work(store, config, { ...run, id: 46 }, prepare, execute), result);
  await assert.rejects(work(store, config, { ...run, actor: "forgejo:999" }, prepare, execute), /outside the runner grant/);
  await assert.rejects(work(store, config, { ...run, request: { ...request, fleetCommit: "e".repeat(40) } }, prepare, execute), /pinned fleet/);
  assert.equal(execute.mock.callCount(), 1);
});

test("the release worker runs the packaged entry only after checking the bytes and version", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-forgejo-release-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const target = join(dir, "package", "cli", "dist");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "main.js"), "fixture");
  writeFileSync(join(dir, "package", "package.json"), JSON.stringify({ name: "@yunuseon/kayra", version: "1.2.3" }));
  const archive = join(dir, "kayra.tgz");
  execFileSync("tar", ["-czf", archive, "-C", dir, "package"]);
  const engine = { kind: "release", version: "1.2.3", sha256: createHash("sha256").update(readFileSync(archive)).digest("hex") } as const;
  const execute = t.mock.fn((entry: string) => {
    assert.equal(readFileSync(entry, "utf8"), "fixture");
    return Promise.resolve(entry);
  });
  const entry = await withVerifiedRelease(engine, archive, dir, execute);
  assert.equal(existsSync(entry), false);
  await assert.rejects(withVerifiedRelease({ ...engine, version: "1.2.4" }, archive, dir, execute), /version/);
  writeFileSync(archive, "replaced");
  await assert.rejects(withVerifiedRelease(engine, archive, dir, execute), /SHA-256/);
  assert.equal(execute.mock.callCount(), 1);
});
