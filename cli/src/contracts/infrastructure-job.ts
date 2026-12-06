import { z } from "zod";
import { err, ok } from "../lib/result.ts";

const commit = z.string().regex(/^[a-f0-9]{40}$/);
const time = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const identity = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9:._/@-]*$/);

export const infrastructureReleaseSchema = z.strictObject({ kind: z.literal("release"),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).readonly();

const engine = z.discriminatedUnion("kind", [
  infrastructureReleaseSchema,
  z.strictObject({ kind: z.literal("source"), commit }).readonly(),
]);

/** Caller-supplied intent. The configured runner supplies authority and checkout location. */
const request = z.strictObject({
  version: z.literal(1),
  requestId: z.uuid(),
  operation: z.enum(["plan", "setup"]),
  server: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(128),
  fleetCommit: commit,
  engine,
}).readonly();

const approval = z.strictObject({ by: identity, at: time }).readonly();
const receipt = z.strictObject({
  request,
  jobId: identity,
  requestedBy: identity,
  approval: approval.nullable(),
  acceptedAt: time,
  startedAt: time.nullable(),
  finishedAt: time.nullable(),
  state: z.enum(["accepted", "running", "succeeded", "failed", "interrupted"]),
  exitCode: z.number().int().min(0).max(255).nullable(),
}).readonly().refine((value) => {
  const { acceptedAt, startedAt, finishedAt, state, exitCode } = value;
  if (value.request.operation === "setup" && value.approval === null) return false;
  if (value.approval !== null && value.approval.at > acceptedAt) return false;
  if (startedAt !== null && startedAt < acceptedAt || finishedAt !== null && finishedAt < (startedAt ?? acceptedAt)) return false;
  if (state === "accepted") return startedAt === null && finishedAt === null && exitCode === null;
  if (state === "running") return startedAt !== null && finishedAt === null && exitCode === null;
  if (state === "succeeded") return startedAt !== null && finishedAt !== null && exitCode === 0;
  if (state === "failed") return startedAt !== null && finishedAt !== null && exitCode !== null && exitCode !== 0;
  return finishedAt !== null && exitCode === null;
});

export type InfrastructureJobRequest = z.infer<typeof request>;
export type InfrastructureJobReceipt = z.infer<typeof receipt>;

export const parseInfrastructureJobRequest = (value: unknown) => {
  const parsed = request.safeParse(value);
  return parsed.success ? ok(parsed.data) : err("invalid infrastructure job request");
};

/** A validated receipt format. The caller must authenticate the source before trusting it. */
export const parseInfrastructureJobReceipt = (value: unknown) => {
  const parsed = receipt.safeParse(value);
  return parsed.success ? ok(parsed.data) : err("invalid infrastructure job receipt");
};

/** Use within one configured fleet when deciding whether a request identity can be reused. */
export const sameInfrastructureJobRequest = (left: InfrastructureJobRequest, right: InfrastructureJobRequest) =>
  left.requestId === right.requestId && left.operation === right.operation &&
  left.server === right.server && left.fleetCommit === right.fleetCommit &&
  (left.engine.kind === "release" ? right.engine.kind === "release" && left.engine.version === right.engine.version && left.engine.sha256 === right.engine.sha256 :
    right.engine.kind === "source" && left.engine.commit === right.engine.commit);
