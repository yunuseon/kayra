import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import { parseCron } from "../../src/deployer/cron.ts";
import { tick } from "../../src/deployer/schedule.ts";

const cron = (spec: string) => {
  const result = parseCron(spec);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

test("platform scheduler invokes only due actions, leaving the queue to its caller", () => {
  // eslint-disable-next-line functional/prefer-immutable-types -- record the actions invoked by the scheduler
  const calls: string[] = [];
  const actions = {
    poll: () => {
      // eslint-disable-next-line functional/immutable-data -- record this action
      calls.push("poll");
    },
    gc: () => {
      // eslint-disable-next-line functional/immutable-data -- record this action
      calls.push("gc");
    },
    expiry: () => {
      // eslint-disable-next-line functional/immutable-data -- record this action
      calls.push("expiry");
    },
    renovate: () => {
      // eslint-disable-next-line functional/immutable-data -- record this action
      calls.push("renovate");
    },
    databases: () => {
      // eslint-disable-next-line functional/immutable-data -- record this action
      calls.push("databases");
    },
  };
  const schedules = { poll: cron("17 * * * *"), gc: cron("0 3 * * *"), expiry: cron("0 8 * * *"), renovate: cron("0 4 * * 1"), databases: cron("30 2 * * *") };
  tick(schedules, actions, new Date(2026, 9, 26, 4, 0));
  deepStrictEqual(calls, ["renovate"]);
  tick(schedules, actions, new Date(2026, 9, 26, 4, 17));
  deepStrictEqual(calls, ["renovate", "poll"]);
  tick({ ...schedules, renovate: undefined }, actions, new Date(2026, 9, 26, 3, 0));
  deepStrictEqual(calls, ["renovate", "poll", "gc"]);
  tick(schedules, actions, new Date(2026, 9, 26, 2, 30));
  tick({ ...schedules, databases: undefined }, actions, new Date(2026, 9, 26, 2, 30));
  tick(schedules, actions, new Date(2026, 9, 26, 8, 0));
  deepStrictEqual(calls, ["renovate", "poll", "gc", "databases", "expiry"]);
});
