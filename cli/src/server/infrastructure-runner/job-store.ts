import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  parseInfrastructureJobReceipt, parseInfrastructureJobRequest, sameInfrastructureJobRequest,
  type InfrastructureJobReceipt, type InfrastructureJobRequest,
} from "../../contracts/infrastructure-job.ts";
import { err, ok } from "../../lib/result.ts";

type Action = "plan" | "setup" | "review-setup" | "inspect" | "execute" | "interrupt" | "resolve-hold";
export type RunnerPolicy = Readonly<{
  fleet: string;
  grants: readonly Readonly<{ principal: string; server: string; actions: readonly Action[] }>[];
  allowSelfApproval?: boolean;
  allowLabSource?: boolean;
}>;

/** Supplied only by an adapter that has verified the approval and the identities. */
export type VerifiedSetupApproval = Readonly<{
  fleet: string;
  request: InfrastructureJobRequest;
  requestedBy: string;
  by: string;
  at: number;
  expiresAt: number;
}>;

const startWindowMs = 300_000;
const evidenceId = /^[a-zA-Z0-9][a-zA-Z0-9:._/@-]{0,127}$/;
const time = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const rowSchema = z.strictObject({
  receipt: z.string(), worker: z.string().nullable(), start_by: time,
}).readonly();
const auditSchema = z.strictObject({
  job_id: z.string(), action: z.enum(["interrupted", "hold-resolved"]), actor: z.string(),
  evidence: z.string().regex(evidenceId), recorded_at: time,
}).readonly();

const decode = (input: unknown) => {
  const row = rowSchema.parse(input);
  const fields: unknown = JSON.parse(row.receipt);
  const receipt = parseInfrastructureJobReceipt(fields);
  if (!receipt.ok) throw new Error("Runner receipt is corrupt");
  return Object.freeze({ receipt: receipt.value, worker: row.worker, startBy: row.start_by });
};

const checked = (receipt: InfrastructureJobReceipt) => {
  const parsed = parseInfrastructureJobReceipt(receipt);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

/**
 * Store one fleet on coordinator-owned local disk. Worker calls use authenticated
 * principals from a trusted adapter. No transport or host operations live here.
 */
export const openInfrastructureJobs = (
  path: string, policy: RunnerPolicy, now = Date.now, mode: "existing" | "initialize" = "existing",
) => {
  if (!isAbsolute(path) || !evidenceId.test(policy.fleet)) throw new Error("Expected a durable fleet database");
  const directory = lstatSync(dirname(path));
  const owner = process.getuid?.();
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || (owner !== undefined && directory.uid !== owner)) {
    throw new Error("Runner state directory must be private and owned by the coordinator");
  }
  if (mode === "initialize") closeSync(openSync(path, "wx", 0o600));
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o077) !== 0 || (owner !== undefined && file.uid !== owner)) {
    throw new Error("Runner state database must be private and owned by the coordinator");
  }
  const database = new DatabaseSync(path);
  const transaction = <T>(run: () => T) => {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  };
  try {
    database.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON");
    if (mode === "initialize") transaction(() => {
      database.exec(`
        CREATE TABLE runner_fleet (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fleet TEXT NOT NULL
        ) STRICT;
        CREATE TABLE runner_jobs (
          request_id TEXT PRIMARY KEY, job_id TEXT UNIQUE NOT NULL, target TEXT NOT NULL,
          phase TEXT NOT NULL, start_by INTEGER NOT NULL, worker TEXT,
          needs_review INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0, 1)), receipt TEXT NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX runner_active_target
          ON runner_jobs(target) WHERE phase IN ('accepted', 'running');
        CREATE TABLE runner_audit (
          job_id TEXT NOT NULL REFERENCES runner_jobs(job_id), action TEXT NOT NULL,
          actor TEXT NOT NULL, evidence TEXT NOT NULL, recorded_at INTEGER NOT NULL,
          PRIMARY KEY (job_id, action)
        ) STRICT;
      `);
      database.prepare("INSERT INTO runner_fleet VALUES (1, ?)").run(policy.fleet);
      database.exec("PRAGMA user_version = 1");
    });
    if (mode === "initialize") {
      const parent = openSync(dirname(path), "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
    if (database.prepare("PRAGMA user_version").get()?.["user_version"] !== 1) {
      throw new Error("Runner state version is unsupported");
    }
    if (database.prepare("SELECT fleet FROM runner_fleet WHERE singleton = 1").get()?.["fleet"] !== policy.fleet) {
      throw new Error("Runner database belongs to another fleet");
    }
  } catch (error) {
    database.close();
    throw error;
  }

  const allowed = (actor: string, action: Action, server: string) =>
    evidenceId.test(actor) && policy.grants.some((grant) => grant.principal === actor &&
      grant.server === server && grant.actions.includes(action));

  const byRequest = database.prepare("SELECT receipt, worker, start_by FROM runner_jobs WHERE request_id = ?");
  const byJob = database.prepare("SELECT receipt, worker, start_by FROM runner_jobs WHERE job_id = ?");
  const active = database.prepare("SELECT receipt, worker, start_by FROM runner_jobs WHERE target = ? AND phase IN ('accepted', 'running')");
  const hold = database.prepare("SELECT job_id FROM runner_jobs WHERE target = ? AND needs_review = 1");
  const write = database.prepare("UPDATE runner_jobs SET phase = ?, receipt = ?, worker = ?, needs_review = ? WHERE job_id = ?");
  const audit = database.prepare("INSERT INTO runner_audit VALUES (?, ?, ?, ?, ?)");
  const load = (input: unknown) => input === undefined ? undefined : decode(input);
  const transition = (receipt: InfrastructureJobReceipt, worker: string | null, needsReview = false) => {
    const value = checked(receipt);
    write.run(value.state, JSON.stringify(value), worker, needsReview ? 1 : 0, value.jobId);
    return value;
  };

  const approvalFor = (actor: string, request: InfrastructureJobRequest, at: number, approval?: VerifiedSetupApproval) => {
    if (approval?.fleet !== policy.fleet || approval.requestedBy !== actor ||
      !sameInfrastructureJobRequest(approval.request, request) || !allowed(approval.by, "review-setup", request.server) ||
      (approval.by === actor && policy.allowSelfApproval !== true) || !time.safeParse(approval.at).success ||
      !time.safeParse(approval.expiresAt).success || approval.at > at || approval.expiresAt <= at) return undefined;
    return approval;
  };
  const expire = (receipt: InfrastructureJobReceipt, at: number) =>
    transition({ ...receipt, state: "interrupted", finishedAt: at }, null);
  const inspect = (actor: string, receipt: InfrastructureJobReceipt) =>
    allowed(actor, "inspect", receipt.request.server) ||
    (receipt.requestedBy === actor && allowed(actor, receipt.request.operation, receipt.request.server));

  return Object.freeze({
    submit: (actor: string, input: unknown, evidence?: VerifiedSetupApproval) => transaction(() => {
      const parsed = parseInfrastructureJobRequest(input);
      if (!parsed.ok) return parsed;
      const request = parsed.value;
      if (!allowed(actor, request.operation, request.server)) return err("operation is outside the runner grant");
      const existing = load(byRequest.get(request.requestId));
      if (existing !== undefined) {
        return existing.receipt.requestedBy === actor && sameInfrastructureJobRequest(existing.receipt.request, request) ?
          ok(existing.receipt) : err("request identity conflict");
      }
      if (request.engine.kind === "source" && policy.allowLabSource !== true) return err("source execution is disabled");
      const at = now();
      const approval = request.operation === "setup" ? approvalFor(actor, request, at, evidence) : null;
      if (approval === undefined) return err("setup requires a current approval for this exact request");
      if (request.operation === "setup" && hold.get(request.server) !== undefined) return err("target held pending inspection");
      const current = load(active.get(request.server));
      if (current !== undefined) {
        if (current.receipt.state !== "accepted" || current.startBy > at) return err("target already has an active job");
        expire(current.receipt, at);
      }
      const receipt = checked({
        request, jobId: randomUUID(), requestedBy: actor,
        approval: approval === null ? null : { by: approval.by, at: approval.at },
        acceptedAt: at, startedAt: null, finishedAt: null,
        state: "accepted", exitCode: null,
      });
      const startBy = Math.min(approval?.expiresAt ?? Infinity, at + startWindowMs);
      database.prepare("INSERT INTO runner_jobs (request_id, job_id, target, phase, start_by, receipt) VALUES (?, ?, ?, ?, ?, ?)")
        .run(request.requestId, receipt.jobId, request.server, receipt.state, startBy, JSON.stringify(receipt));
      return ok(receipt);
    }),
    lookup: (actor: string, requestId: string) => {
      const stored = load(byRequest.get(requestId));
      return stored !== undefined && inspect(actor, stored.receipt) ? ok(stored.receipt) : err("runner job unavailable");
    },
    start: (worker: string, jobId: string) => transaction(() => {
      const stored = load(byJob.get(jobId));
      if (stored === undefined || !allowed(worker, "execute", stored.receipt.request.server) || stored.receipt.state !== "accepted") {
        return err("job is unavailable for execution");
      }
      const { receipt, startBy } = stored;
      const at = now();
      if (at >= startBy || !allowed(receipt.requestedBy, receipt.request.operation, receipt.request.server) ||
        (receipt.request.engine.kind === "source" && policy.allowLabSource !== true) ||
        (receipt.approval !== null && (!allowed(receipt.approval.by, "review-setup", receipt.request.server) ||
          (receipt.approval.by === receipt.requestedBy && policy.allowSelfApproval !== true)))) {
        expire(receipt, at);
        return err("job authorization expired or was revoked before execution");
      }
      return ok(transition({ ...receipt, state: "running", startedAt: at }, worker));
    }),
    complete: (worker: string, jobId: string, exitCode: number) => transaction(() => {
      const stored = load(byJob.get(jobId));
      if (stored?.worker !== worker || stored.receipt.state !== "running" ||
        !allowed(worker, "execute", stored.receipt.request.server) || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
        return err("job completion is unavailable");
      }
      const { receipt } = stored;
      const state = exitCode === 0 ? "succeeded" : "failed";
      return ok(transition({ ...receipt, state, exitCode, finishedAt: now() }, worker, state === "failed" && receipt.request.operation === "setup"));
    }),
    interrupt: (actor: string, jobId: string, expectedWorker: string, evidenceRef: string) => transaction(() => {
      const stored = load(byJob.get(jobId));
      if (stored?.worker !== expectedWorker || stored.receipt.state !== "running" ||
        !allowed(actor, "interrupt", stored.receipt.request.server) || !evidenceId.test(evidenceRef)) return err("interruption is unavailable");
      const { receipt } = stored;
      const at = now();
      audit.run(jobId, "interrupted", actor, evidenceRef, at);
      return ok(transition({ ...receipt, state: "interrupted", finishedAt: at }, expectedWorker, receipt.request.operation === "setup"));
    }),
    resolveHold: (actor: string, jobId: string, inspectionRef: string) => transaction(() => {
      const stored = load(byJob.get(jobId));
      if (stored === undefined || hold.get(stored.receipt.request.server)?.["job_id"] !== jobId ||
        !allowed(actor, "resolve-hold", stored.receipt.request.server) || !evidenceId.test(inspectionRef)) return err("hold resolution is unavailable");
      audit.run(jobId, "hold-resolved", actor, inspectionRef, now());
      write.run(stored.receipt.state, JSON.stringify(stored.receipt), stored.worker, 0, jobId);
      return ok(stored.receipt);
    }),
    history: (actor: string, requestId: string) => {
      const stored = load(byRequest.get(requestId));
      if (stored === undefined || !allowed(actor, "inspect", stored.receipt.request.server)) return err("runner audit unavailable");
      return ok(Object.freeze(database.prepare("SELECT * FROM runner_audit WHERE job_id = ? ORDER BY recorded_at, rowid")
        .all(stored.receipt.jobId).map((row) => auditSchema.parse(row))));
    },
    running: (worker: string) => Object.freeze(database.prepare("SELECT receipt, worker, start_by FROM runner_jobs WHERE phase = 'running' AND worker = ?")
      .all(worker).map((row) => decode(row).receipt)),
    /** One watcher per database. The operating system drops the lock with the process that holds it. */
    exclusive: () => {
      const lock = new DatabaseSync(`${path}.watch`);
      try {
        lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
      } catch {
        lock.close();
        throw new Error("Another watcher already uses this runner database");
      }
      return () => { lock.close(); };
    },
    close: () => { database.close(); },
  });
};
