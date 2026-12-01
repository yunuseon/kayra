import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseInfrastructureJobReceipt, parseInfrastructureJobRequest, sameInfrastructureJobRequest } from "../../src/contracts/infrastructure-job.ts";

const request = {
  version: 1, requestId: "583c3682-2f09-4c50-8fa4-956380cbd501", operation: "setup", server: "lab-nas",
  fleetCommit: "a".repeat(40), engine: { kind: "release", version: "0.26.1", sha256: "b".repeat(64) },
} as const;

test("runner requests pin code and target without supplying authority or execution inputs", () => {
  const parsed = parseInfrastructureJobRequest(request);
  assert.ok(parsed.ok);
  for (const invalid of [
    { ...request, server: "--check" },
    { ...request, fleetCommit: "main" },
    { ...request, operation: "deploy" },
    { ...request, requestedBy: "github:operator" },
    { ...request, argv: ["ansible-playbook"] },
    { ...request, engine: { ...request.engine, sha256: "latest" } },
  ]) assert.equal(parseInfrastructureJobRequest(invalid).ok, false);
  assert.equal(sameInfrastructureJobRequest(parsed.value, { ...parsed.value }), true);
  assert.equal(sameInfrastructureJobRequest(parsed.value, { ...parsed.value, operation: "plan" }), false);
  assert.equal(sameInfrastructureJobRequest(parsed.value, { ...parsed.value, fleetCommit: "c".repeat(40) }), false);
  assert.equal(sameInfrastructureJobRequest(parsed.value, { ...parsed.value, engine: { kind: "source", commit: "d".repeat(40) } }), false);
});

test("receipts keep approval, execution and interrupted outcomes distinct", () => {
  const approved = {
    request, jobId: "ci:485", requestedBy: "ci:operator", approval: { by: "ci:reviewer", at: 100 },
    acceptedAt: 110, startedAt: null, finishedAt: null, state: "accepted", exitCode: null,
  } as const;
  assert.equal(parseInfrastructureJobReceipt(approved).ok, true);
  assert.equal(parseInfrastructureJobReceipt({ ...approved, approval: null }).ok, false);
  assert.equal(parseInfrastructureJobReceipt({ ...approved, request: { ...request, operation: "plan" }, approval: null }).ok, true);
  assert.equal(parseInfrastructureJobReceipt({ ...approved, approval: { by: "ci:reviewer", at: 111 } }).ok, false);
  const completed = { ...approved, state: "succeeded", startedAt: 120, finishedAt: 130, exitCode: 0 };
  assert.equal(parseInfrastructureJobReceipt(completed).ok, true);
  assert.equal(parseInfrastructureJobReceipt({ ...completed, finishedAt: 119 }).ok, false);
  assert.equal(parseInfrastructureJobReceipt({ ...completed, state: "failed" }).ok, false);
  assert.equal(parseInfrastructureJobReceipt({ ...completed, state: "interrupted" }).ok, false);
  assert.equal(parseInfrastructureJobReceipt({ ...completed, state: "interrupted", exitCode: null }).ok, true);
});
