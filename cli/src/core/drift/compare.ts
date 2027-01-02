import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { textAt } from "../adapters/fs.ts";
import type { Server } from "../fleet/model.ts";
import type { Io } from "../interpreter/io.ts";
import { interpret } from "../interpreter/loop.ts";
import type { Progress } from "../interpreter/progress.ts";
import { beforeComparison, comparison } from "../recipes/host.ts";
import type { Engine } from "../recipes/steps.ts";
import { titleOf } from "../plan/describe.ts";
import type { Plan } from "../plan/model.ts";
import type { Change } from "../status/model.ts";
import { flat } from "../text/spans.ts";
import { err, ok } from "../../lib/result.ts";
import { typed } from "../../lib/typed.ts";
import { ansibleDifferences, reasonOf, tofuDifferences, type Compared, type Report } from "./model.ts";

/** Runs a plan with nothing of it shown: its output, or why it did not end well. */
const quietly = async (plan: Plan, signal: Io["signal"]) => {
  /* eslint-disable functional/immutable-data, functional/prefer-immutable-types -- what the run says, collected as it comes */
  const told: { readonly said: string[]; readonly output: string[]; readonly failed: string[] } = { said: [], output: [], failed: [] };
  const io = typed<Io>({
    out: () => undefined,
    err: (text) => { told.said.push(flat(text)); },
    // Nobody is there to answer: a step that asks stops.
    ask: () => Promise.resolve(undefined),
    output: (chunk) => { told.output.push(chunk); },
    ...(signal === undefined ? {} : { signal }),
  });
  const progress: Progress = {
    plan: (_plan, work) => work(),
    step: async (step, _at, work) => {
      const done = await work();
      if (done.failed || done.stopped) told.failed.push(titleOf(step));
      return done;
    },
  };
  /* eslint-enable functional/immutable-data, functional/prefer-immutable-types */
  const passed = await interpret(plan, io, progress);
  const output = stripVTControlCharacters(told.output.join(""));
  return passed ? ok<string>(output) : err(reasonOf(told.failed[0] ?? "interrupted", told.said, output));
};

/** The playbooks write what they would change to `changes` (ansible/callback_plugins/kayra.py). */
const recording = (plan: Plan, changes: string) =>
  typed<Plan>(plan.map((step) => (step.kind === "run" && step.argv[0] === "ansible-playbook" ? { ...step, env: { ...step.env, KAYRA_CHANGES: changes } } : step)));

/** What a server lacks of the fleet as this checkout has it, asked only once there are differences to explain. */
type Undeployed = (server: Server) => Promise<readonly Change[]>;

const compare = async (engine: Engine, server: Server, undeployed: Undeployed, signal: Io["signal"]) => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-drift-"));
  const changes = join(dir, "changes");
  try {
    const ran = await quietly(recording(comparison(engine, server), changes), signal);
    if (!ran.ok) return typed<Compared>({ kind: "not-compared", reason: ran.error });
    const differences = [...tofuDifferences(ran.value), ...ansibleDifferences(textAt(changes) ?? "")];
    return typed<Compared>(differences.length === 0 ? { kind: "same" } : { kind: "differs", differences, undeployed: await undeployed(server) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

type Ready = { readonly server: Server; readonly stopped: string | undefined };

/**
 * Each server against the fleet as this checkout has it. What comes before is
 * asked one server after the other, since two fetches in one repository trip
 * over each other; the comparisons, a minute or two each, run at once.
 */
export const drift = async (engine: Engine, servers: readonly Server[], undeployed: Undeployed, signal: Io["signal"]) => {
  const ready = await servers.reduce<Promise<readonly Ready[]>>(async (before, server) => {
    const so = await before;
    const guards = beforeComparison(engine, server);
    const ran = guards.ok ? await quietly(guards.value, signal) : guards;
    return typed<readonly Ready[]>([...so, { server, stopped: ran.ok ? undefined : ran.error }]);
  }, Promise.resolve([]));
  return typed<readonly Report[]>(
    await Promise.all(
      ready.map(async ({ server, stopped }) =>
        typed<Report>({ server, compared: stopped === undefined ? await compare(engine, server, undeployed, signal) : { kind: "not-compared", reason: stopped } })),
    ),
  );
};
