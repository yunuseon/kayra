import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { InfrastructureJobReceipt, InfrastructureJobRequest } from "../contracts/infrastructure-job.ts";
import { typed } from "../lib/typed.ts";
import type { openInfrastructureJobs } from "../server/infrastructure-runner/job-store.ts";
import type { forgejo } from "./forgejo.ts";
import { preview, work, type Worker } from "./worker.ts";

type Provider = Pick<ReturnType<typeof forgejo>, "live" | "read">;
type Store = ReturnType<typeof openInfrastructureJobs>;
type Outcome = Readonly<{ receipt: InfrastructureJobReceipt }> | Readonly<{ refused: string }>;

const reason = (error: unknown) => error instanceof Error ? error.message : "unknown failure";

const count = z.number().int().nonnegative();
const countsSchema = z.strictObject({
  ok: count, changed: count, skipped: count, rescued: count, ignored: count, failed: count, unreachable: count,
}).readonly();

/** Everything the workflow account may learn: states, times and counts, never a line of the plan's output. */
export const resultSchema = z.strictObject({
  version: z.literal(1),
  runId: z.number().int().positive(),
  requestId: z.uuid().nullable(),
  server: z.string().nullable(),
  state: z.enum(["succeeded", "failed", "interrupted", "refused"]),
  exitCode: z.number().int().nullable(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  tasks: countsSchema.nullable(),
}).readonly();
type Result = z.infer<typeof resultSchema>;

const planTimeoutMs = 20 * 60_000;
const recap = /^\s*(?:\S+: )?\d+ ok · \d+ changed(?: · \d+ (?:skipped|rescued|ignored|failed|unreachable))*\s*$/;

/** The last play's recap, as numbers. */
export const taskCounts = (log: string) => {
  const line = log.split("\n").findLast((text) => recap.test(text));
  if (line === undefined) return null;
  const of = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(line)?.[1] ?? 0);
  return countsSchema.parse({ ok: of("ok"), changed: of("changed"), skipped: of("skipped"),
    rescued: of("rescued"), ignored: of("ignored"), failed: of("failed"), unreachable: of("unreachable") });
};

const logFile = (config: Worker, requestId: string) => join(dirname(config.database), "logs", `${requestId}.log`);

const resultsDirectory = (config: Worker) => {
  if (config.results === undefined) throw new Error("watch needs a results directory in the worker configuration");
  const directory = lstatSync(config.results);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o022) !== 0) {
    throw new Error("The results directory must belong to the executor and be writable by nobody else");
  }
  return config.results;
};

const publish = (directory: string, result: Result) => {
  const file = join(directory, `${String(result.runId)}.json`);
  const draft = `${file}.draft`;
  rmSync(draft, { force: true });
  writeFileSync(draft, JSON.stringify(resultSchema.parse(result)) + "\n", { flag: "wx", flush: true });
  chmodSync(draft, 0o644);
  renameSync(draft, file);
  const parent = openSync(directory, "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
};

const resultOf = (config: Worker, runId: number, outcome: Outcome) => {
  if ("refused" in outcome) {
    return resultSchema.parse({ version: 1, runId, requestId: null, server: null, state: "refused",
      exitCode: null, startedAt: null, finishedAt: null, tasks: null });
  }
  const { request, state, exitCode, startedAt, finishedAt } = outcome.receipt;
  const log = logFile(config, request.requestId);
  return resultSchema.parse({ version: 1, runId, requestId: request.requestId, server: request.server, state, exitCode, startedAt, finishedAt,
    tasks: existsSync(log) ? taskCounts(readFileSync(log, "utf8")) : null });
};

/** The plan's output can quote configuration, so it stays in a file only the executor reads. */
// eslint-disable-next-line functional/prefer-immutable-types -- an AbortSignal is the platform's own mutable object
export const loggedPreview = (stop: AbortSignal) => async (config: Worker, request: InfrastructureJobRequest, entry: string) => {
  const file = logFile(config, request.requestId);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const log = openSync(file, "wx", 0o600);
  try {
    return await preview(config, request, entry, { output: log, signal: AbortSignal.any([stop, AbortSignal.timeout(planTimeoutMs)]) });
  } finally { closeSync(log); }
};

/** One look at Forgejo: answers every live run that has no result yet, one after the other. */
export const sweep = async (
  // eslint-disable-next-line functional/prefer-immutable-types -- an AbortSignal is the platform's own mutable object
  provider: Provider, store: Store, config: Worker, stop: AbortSignal,
  run: (authenticated: Awaited<ReturnType<Provider["read"]>>) => Promise<InfrastructureJobReceipt> =
  (authenticated) => work(store, config, authenticated, undefined, loggedPreview(stop)),
) => {
  const directory = resultsDirectory(config);
  for (const entry of await provider.live()) {
    if (stop.aborted) return;
    if (existsSync(join(directory, `${String(entry.id)}.json`))) continue;
    // Again, because an earlier plan may have taken minutes and this run may be cancelled by now.
    const current = entry.allowed ? await provider.read(entry.id) : undefined;
    if (current !== undefined && current.state !== "running") continue;
    const outcome = current === undefined ? typed<Outcome>({ refused: "the run carries no allowed request from the pinned workflow" }) :
      await run(current).then((receipt) => typed<Outcome>({ receipt }), (error: unknown) => typed<Outcome>({ refused: reason(error) }));
    publish(directory, resultOf(config, entry.id, outcome));
    console.error(`run ${String(entry.id)}: ${"refused" in outcome ? `refused, ${outcome.refused}` : `${outcome.receipt.request.requestId} ${outcome.receipt.state}`}`);
  }
};

/** A job this executor left running when it died has no trusted exit code. */
export const releaseAbandoned = (store: Store, config: Worker) => {
  store.running(config.principal).forEach((receipt) => {
    const released = store.interrupt(config.principal, receipt.jobId, config.principal, "executor:restarted");
    if (!released.ok) throw new Error(released.error);
    console.error(`${receipt.request.requestId} interrupted: the executor restarted while it ran`);
  });
};

// eslint-disable-next-line functional/prefer-immutable-types -- an AbortSignal is the platform's own mutable object
export const watch = async (provider: Provider, store: Store, config: Worker, everyMs: number, stop: AbortSignal) => {
  resultsDirectory(config);
  const release = store.exclusive();
  try {
    releaseAbandoned(store, config);
    console.error(`Watching for plans every ${String(everyMs / 1000)}s`);
    while (!stop.aborted) {
      await sweep(provider, store, config, stop).catch((error: unknown) => {
        console.error(`sweep failed, trying again: ${reason(error)}`);
      });
      await sleep(everyMs, undefined, { signal: stop }).catch(() => undefined);
    }
  } finally { release(); }
};
