import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { parseApp, type App } from "../../src/deployer/app.ts";
import { backUpDatabases, parseRunning, restoreDatabases, type DatabaseEffects, type Running } from "../../src/deployer/runs/databases.ts";
import { resume } from "../../src/deployer/runs/restore.ts";
import { err, ok } from "../../src/lib/result.ts";
import { commit, must, name, rid, shop } from "./support.ts";

const registered = (app: string, databases: unknown): App =>
  must(parseApp(app, { ...shop, name: app, databases }));

const orders = registered("orders", [{ service: "db", name: "orders" }, { service: "db", name: "audit" }]);

const containers: readonly Running[] = [
  { id: "db1", project: "orders", service: "db" },
  { id: "web1", project: "orders_blue", service: "web-blue" },
];

/** A server that records what was done; `fail` names an action on a database that exits non-zero. */
const world = (overrides: Partial<DatabaseEffects> = {}, fail?: string): { readonly fx: DatabaseEffects; readonly did: readonly string[] } => {
  // eslint-disable-next-line functional/prefer-immutable-types -- the fake world's recorder
  const did: string[] = [];
  const note = (entry: string): void => {
    // eslint-disable-next-line functional/immutable-data -- the fake world's recorder
    did.push(entry);
  };
  const fx: DatabaseEffects = {
    log: () => undefined,
    running: () => Promise.resolve(ok(containers)),
    database: (action, container, database, file) => {
      note(`${action} ${container} ${database} ${file}`);
      return Promise.resolve({ code: fail === `${action} ${database}` ? 1 : 0, stdout: "" });
    },
    exists: () => true,
    diskFree: () => 10_000_000_000,
    stop: (ids) => {
      note(`stop ${ids.join(",")}`);
      return Promise.resolve({ code: fail === "stop" ? 1 : 0, stdout: "" });
    },
    clear: () => { note("clear"); },
    lastRelease: () => commit("a"),
    replacing: () => {
      note("replacing");
      return Promise.resolve();
    },
    deploy: (_, sha) => {
      note(`deploy ${sha.slice(0, 1)}`);
      return Promise.resolve(fail === "deploy" ? { ok: false, error: "not ready" } : { ok: true, sha });
    },
    ...overrides,
  };
  return { fx, did };
};

test("a registration names its databases, and one from before they were declared has none", () => {
  deepStrictEqual(registered("orders", undefined).databases, []);
  deepStrictEqual(registered("orders", [{ service: "db", name: "orders" }]).databases, [{ service: "db", name: "orders" }]);
  ["x'; drop", "Orders", "a".repeat(41), ""].forEach((bad) => {
    strictEqual(parseApp("orders", { ...shop, name: "orders", databases: [{ service: "db", name: bad }] }).ok, false, bad);
  });
  strictEqual(parseApp("orders", { ...shop, name: "orders", databases: [{ service: "../db", name: "orders" }] }).ok, false);
  strictEqual(parseApp("orders", { ...shop, name: "orders", databases: "orders" }).ok, false);
});

test("the job dumps every declared database, and only those", async () => {
  const { fx, did } = world();
  deepStrictEqual(await backUpDatabases([shop, orders], "/p", fx), { ok: true });
  deepStrictEqual(did, ["dump db1 orders /p/backups/databases/orders/db/orders.dump", "dump db1 audit /p/backups/databases/orders/db/audit.dump"]);
});

test("one database that is not dumped fails the job, and the others are dumped all the same", async () => {
  const { fx, did } = world({}, "dump orders");
  deepStrictEqual(await backUpDatabases([orders], "/p", fx), { ok: false, error: "orders's orders: not dumped" });
  strictEqual(did.length, 2);
});

test("a database that is down fails the job; an app never deployed does not; a full disk takes no dump", async () => {
  strictEqual((await backUpDatabases([orders], "/p", world({ running: () => Promise.resolve(ok([])) }).fx)).error, "orders's orders: service db is not running; orders's audit: service db is not running");
  strictEqual((await backUpDatabases([orders], "/p", world({ running: () => Promise.resolve(err("docker did not say what runs")) }).fx)).ok, false);
  deepStrictEqual(await backUpDatabases([orders], "/p", world({ lastRelease: () => undefined }).fx), { ok: true });
  const full = world({ diskFree: () => 1_000 });
  strictEqual((await backUpDatabases([orders], "/p", full.fx)).ok, false);
  deepStrictEqual(full.did, []);
});

test("a restore loads beside what is in use, stops the app but not its database, swaps, and deploys the release that ran", async () => {
  const { fx, did } = world();
  deepStrictEqual(await restoreDatabases(orders, "/p", fx), { ok: true, sha: commit("a") });
  const file = (database: string): string => `/p/backups/restore/orders/db/${database}.dump`;
  deepStrictEqual(did, [
    `load db1 orders ${file("orders")}`, `load db1 audit ${file("audit")}`, "replacing", "stop web1",
    `swap db1 orders ${file("orders")}`, `swap db1 audit ${file("audit")}`, "deploy a", "clear",
  ]);
});

test("a restore that cannot begin changes nothing, and leaves no data behind", async () => {
  const untouched = async (overrides: Partial<DatabaseEffects>, why: string, app = orders): Promise<void> => {
    const { fx, did } = world(overrides);
    const outcome = await restoreDatabases(app, "/p", fx);
    strictEqual(outcome.ok, false);
    strictEqual(outcome.error?.includes(why), true, outcome.error);
    deepStrictEqual(did, ["clear"]);
  };
  await untouched({}, "declares no databases", shop);
  await untouched({ lastRelease: () => undefined }, "deploy it first");
  await untouched({ exists: (path) => !path.endsWith("audit.dump") }, "holds no db/audit");
  await untouched({ running: () => Promise.resolve(ok([])) }, "is not running");
  await untouched({ diskFree: () => 1_000 }, "less than 1 GiB free");
  const { fx, did } = world({}, "load audit");
  strictEqual((await restoreDatabases(orders, "/p", fx)).error, "the backup did not load; nothing was changed");
  strictEqual(did.some((each) => /stop|swap|deploy/.test(each)), false);
});

test("once stopped, the app is started again whatever became of its databases", async () => {
  const broken = world({}, "swap audit");
  deepStrictEqual(await restoreDatabases(orders, "/p", broken.fx), { ok: false, sha: commit("a"), error: "a database was not replaced; see the log; the app runs again" });
  strictEqual(broken.did.includes("deploy a"), true);
  const stuck = world({}, "stop");
  strictEqual((await restoreDatabases(orders, "/p", stuck.fx)).ok, false);
  strictEqual(stuck.did.some((each) => each.startsWith("swap")), false);
  strictEqual(stuck.did.includes("deploy a"), true);
  strictEqual((await restoreDatabases(orders, "/p", world({}, "deploy").fx)).error, "the databases are restored, but the app did not start again: not ready");
});

test("a restore the deployer went away from leaves the release that ran to start again, once it had stopped the app", () => {
  const run = { id: rid, owner: "orders", what: "restore databases", why: "restore", state: "failure", started: "2026-10-18T09:58:48Z", interrupted: "running" } as const;
  deepStrictEqual(resume([{ ...run, replaced: true }]), { kind: "live" });
  deepStrictEqual(resume([run]), { kind: "none" });
});

test("docker ps, read: an app's containers, its copies' included, and no other app's", () => {
  deepStrictEqual(parseRunning({ ...shop, name: name("orders") }, "db1|orders|db\nweb1|orders_blue|web-blue\nx|orders2|web\n"), containers);
});
