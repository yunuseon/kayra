import { deepStrictEqual, ok as assert, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { appProjects } from "../../src/deployer/build/copies.ts";
import { copyFile, copyMemory, copyRoutes, leftOver, liveCopy, parseAppContainers, parseBlueGreen, serving, withCandidate, type AppContainer, type BlueGreen, type Color } from "../../src/deployer/build/blue-green.ts";
import { parseBundle } from "../../src/deployer/build/bundle.ts";
import { parseRoutes } from "../../src/deployer/build/routes.ts";
import type { Answer, CopyEffects } from "../../src/deployer/runs/blue-green.ts";
import { deploy, type Effects } from "../../src/deployer/runs/run.ts";
import { ok } from "../../src/lib/result.ts";
import { assess } from "../../src/deployer/health.ts";
import { commit, must, name, noCopies, shop } from "./support.ts";

const app = name("shop");
const domain = "shop.example.com";
const spec: BlueGreen = { services: { db: "stable", worker: "single" }, overlap: true };
const admitted = JSON.stringify({
  name: "shop",
  networks: { default: { name: "shop_default", ipam: {} }, private: { name: "shop_private", ipam: {}, internal: true } },
  services: {
    web: {
      image: "localhost:5000/shop/web:1", mem_limit: "268435456", environment: { PASSWORD: "a$$b" }, labels: { own: "kept" },
      depends_on: { db: { condition: "service_healthy", required: true }, cache: { condition: "service_started", required: true } },
      networks: { default: null, private: { aliases: ["front"] } },
    },
    cache: { image: "localhost:5000/shop/cache:1", mem_limit: "67108864", networks: { default: null } },
    worker: { image: "localhost:5000/shop/web:1", restart: "always", deploy: { replicas: 2, resources: { limits: { memory: "67108864" } } }, networks: { private: null } },
    db: { image: "localhost:5000/shop/db:1", mem_limit: "536870912", networks: { private: null } },
  },
});
const routes = must(parseRoutes([
  { host: "www", service: "web", port: 3000, check: "/healthz" },
  { host: "www", path: "/signup", service: "web", port: 3000, rate_limit: { average: 20, period: "10m", burst: 5 } },
]));
/** What is at a path of a written file. */
const at = (text: string, ...path: readonly string[]) =>
  path.reduce<unknown>((value, key) => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined), JSON.parse(text));
const keys = (value: unknown) => Object.keys(typeof value === "object" && value !== null ? value : {});

test("blue_green is checked, not trusted", () => {
  deepStrictEqual(parseBlueGreen(undefined), { ok: true, value: undefined });
  deepStrictEqual(parseBlueGreen({}), { ok: true, value: { services: {}, overlap: true } });
  deepStrictEqual(parseBlueGreen({ services: { db: "stable" }, overlap: false }), { ok: true, value: { services: { db: "stable" }, overlap: false } });
  for (const bad of [true, [], "x", { stable: ["db"] }, { overlap: "no" }, { services: ["db"] }, { services: { db: "shared" } }, { services: { "a b": "stable" } }]) {
    strictEqual(parseBlueGreen(bad).ok, false, JSON.stringify(bad));
  }
});

test("a bundle carries blue_green there and back; without it, none", () => {
  const raw = { sha: commit("a"), images: [], compose: [{ path: "compose.yml", content: "" }], routes: [] };
  deepStrictEqual(must(parseBundle(app, commit("a"), raw)).blueGreen, undefined);
  const bundle = must(parseBundle(app, commit("a"), { ...raw, blue_green: { services: { db: "stable" } } }));
  deepStrictEqual(bundle.blueGreen, { services: { db: "stable" }, overlap: true });
  strictEqual(parseBundle(app, commit("a"), { ...raw, blue_green: { services: { db: "shared" } } }).ok, false);
});

test("a copy: its own names and networks, the shared service's network beside them, the address only Traefik uses", () => {
  const copy = must(copyFile(app, "green", spec, routes, admitted));
  const web = (key: string) => at(copy, "services", "web-green", key);
  deepStrictEqual(keys(at(copy, "services")), ["web-green", "cache-green", "worker-green"]);
  deepStrictEqual(web("networks"), {
    default: { aliases: ["web"], gw_priority: 1 },
    private: { aliases: ["web", "front"], gw_priority: 1 },
    "kayra-shared-private": null,
    "platform-public": { aliases: ["web.green.shop.kayra.internal"] },
  });
  deepStrictEqual(web("depends_on"), { "cache-green": { condition: "service_started", required: true } });
  deepStrictEqual(web("environment"), { PASSWORD: "a$$b" });
  deepStrictEqual(web("labels"), { own: "kept", "kayra.stable": "db" });
  deepStrictEqual([web("restart"), at(copy, "services", "worker-green", "restart")], ["unless-stopped", "always"]);
  deepStrictEqual(at(copy, "networks"), {
    default: { ipam: {} },
    private: { ipam: {}, internal: true },
    "kayra-shared-private": { name: "shop_private", external: true },
    "platform-public": { name: "platform-public", external: true },
  });
});

test("a copy's memory: every limit in it, replicas counted, nothing shared", () => {
  strictEqual(must(copyMemory(spec, admitted)), 268435456 + 67108864 + 2 * 67108864);
});

test("Traefik's file names the live copy; the candidate is beside it, only for its token", () => {
  const live = copyRoutes(app, domain, routes, "blue");
  strictEqual(liveCopy(app, live), "blue");
  const both = withCandidate(live, copyRoutes(app, domain, routes, "green", "t0k"));
  strictEqual(liveCopy(app, both), "blue");
  const http = (...path: readonly string[]) => at(both, "http", ...path);
  const priority = (router: string) => Number(http("routers", router, "priority"));
  deepStrictEqual(keys(http("routers")), ["shop_live_0", "shop_live_1", "shop_candidate_0", "shop_candidate_1"]);
  strictEqual(http("routers", "shop_candidate_0", "rule"), "Host(`www.shop.example.com`) && Header(`X-Kayra-Candidate`, `t0k`)");
  deepStrictEqual(http("routers", "shop_live_1", "middlewares"), ["shop_live", "shop_live_1_limit"]);
  deepStrictEqual(http("routers", "shop_candidate_1", "middlewares"), ["shop_candidate"]);
  deepStrictEqual(http("middlewares", "shop_live_1_limit"), { rateLimit: { average: 20, period: "10m", burst: 5 } });
  strictEqual(http("services", "shop_live_0", "loadBalancer", "servers", "0", "url"), "http://web.blue.shop.kayra.internal:3000");
  assert(priority("shop_live_1") > priority("shop_live_0"));
  assert(priority("shop_candidate_0") > priority("shop_live_1"));
  deepStrictEqual(keys(at(withCandidate(undefined, copyRoutes(app, domain, routes, "blue", "t")), "http", "routers")), ["shop_candidate_0", "shop_candidate_1"]);
  for (const broken of [undefined, "", "{", "[]", "{}"]) strictEqual(liveCopy(app, broken), undefined);
});

const container = (id: string, service: string, copy?: Color, stable: readonly string[] = ["db"]): AppContainer => ({ id, copy, service, state: "running", stable: copy === undefined ? [] : stable });

test("an app's containers, and no other app's", () => {
  deepStrictEqual(parseAppContainers(app, "1|shop|db||running\n2|shop_blue|web-blue|db,mq|exited\n3|shop-two|web||running\n4|shop_red|web||running\n"), [
    { id: "1", copy: undefined, service: "db", stable: [], state: "running" },
    { id: "2", copy: "blue", service: "web-blue", stable: ["db", "mq"], state: "exited" },
  ]);
});

test("what serves, and what is left over: never what the live copy shares", () => {
  const before = [container("db", "db"), container("web", "web")];
  deepStrictEqual(serving(undefined, before, ["db"]).map(({ id }) => id), ["web"]);
  deepStrictEqual(leftOver(undefined, before), { copies: [], containers: [] });
  const during = [...before, container("b", "web-blue", "blue"), container("g", "web-green", "green")];
  deepStrictEqual(leftOver("blue", during), { copies: ["green"], containers: ["web"] });
  deepStrictEqual(leftOver(undefined, during), { copies: ["blue", "green"], containers: [] });
  deepStrictEqual(leftOver("green", before), { copies: [], containers: [] });
});

test("health counts an app's copies as the app", () => {
  const facts = { apps: [{ name: "shop", released: true }], diskUsed: 0.1, memoryAvailable: 0.5 };
  const web = { project: "shop_green", name: "shop_green-web-green-1", state: "running", status: "Up 2 minutes (healthy)" };
  deepStrictEqual(assess({ ...facts, containers: [web] }).problems, []);
  deepStrictEqual(assess({ ...facts, containers: [{ ...web, state: "exited", status: "Exited (1)" }] }).problems, ["shop_green: shop_green-web-green-1 Exited (1)"]);
  deepStrictEqual(appProjects("shop"), ["shop", "shop_blue", "shop_green"]);
});

type Start = { readonly live?: Color; readonly containers?: readonly AppContainer[]; readonly blueGreen?: object | null; readonly fail?: string; readonly memory?: number; readonly status?: number };

/** A server whose Traefik follows the file at once; `fail` names what goes wrong. */
const world = ({ live, containers = [], blueGreen = { services: { db: "stable", worker: "single" } }, fail, memory, status = 200 }: Start) => {
  // eslint-disable-next-line functional/prefer-immutable-types -- the fake server's state
  const server: { file: string | undefined; containers: readonly AppContainer[] } = { file: live === undefined ? undefined : copyRoutes(app, domain, routes, live), containers };
  // eslint-disable-next-line functional/prefer-immutable-types -- the fake world's recorder
  const did: string[] = [];
  const exit = (entry: string, now: readonly AppContainer[] = server.containers) => {
    /* eslint-disable functional/immutable-data -- the fake server */
    did.push(entry);
    server.containers = now;
    /* eslint-enable functional/immutable-data */
    return Promise.resolve({ code: fail === entry ? 1 : 0, stdout: "" });
  };
  const copies: CopyEffects = {
    ...noCopies,
    observe: () => Promise.resolve(ok({ live: liveCopy(app, server.file), routes: server.file, containers: server.containers })),
    policy: () => exit("blue/green policy"),
    memory: () => memory ?? 4 * 1024 ** 3,
    startShared: (_, services) => exit(`shared ${services.join(",")}`),
    startCopy: (_, color, services) => exit(`start ${services.join(",")}`, [...server.containers, ...services.map((service) => container(service, service, color))]),
    logs: (_, color) => exit(`logs ${color}`),
    removeCopy: (_, color) => exit(`remove ${color}`, server.containers.filter((each) => each.copy !== color)),
    stop: (ids) => exit(`stop ${ids.join(",")}`),
    discard: (ids) => exit(`discard ${ids.join(",")}`, server.containers.filter((each) => !ids.includes(each.id))),
    route: (_, content) => {
      // eslint-disable-next-line functional/immutable-data -- the fake server
      server.file = content;
      const now = liveCopy(app, content) ?? "none";
      return exit(`visitors: ${now}${content?.includes("_candidate") === true ? ", candidate" : ""}`).then(() => undefined);
    },
    ask: (_, token) => {
      const from = at(server.file ?? "{}", "http", "middlewares", token === undefined ? "shop_live" : "shop_candidate", "headers", "customResponseHeaders", "X-Kayra-Copy");
      return Promise.resolve<Answer>({ status: token === undefined ? 200 : status, copy: fail === "switch" && token === undefined || typeof from !== "string" ? "" : from });
    },
  };
  const wire = [{ host: "www", service: "web", port: 3000, check: "/healthz" }];
  const fx: Effects = {
    log: () => undefined,
    resolve: () => Promise.resolve(ok(commit("a"))),
    prepare: () => Promise.resolve(ok({ sha: commit("a"), images: [], compose: [{ path: "compose.yml", content: "" }], routes: wire, blue_green: blueGreen })),
    runtime: { config: () => Promise.resolve({ code: 0, stdout: admitted }), up: () => exit("up in place") },
    policy: () => Promise.resolve({ code: 0, stdout: "" }),
    secrets: () => ok({}),
    workdir: () => Promise.resolve("/tmp/run"),
    writeRoutes: () => Promise.resolve(),
    record: () => exit("record").then(() => undefined),
    diskFree: () => 10_000_000_000,
    lastRelease: () => undefined,
    logs: () => Promise.resolve({ code: 0, stdout: "" }),
    replacing: () => exit("replacing").then(() => undefined),
    status: () => Promise.resolve(),
    probe: () => Promise.resolve(200),
    pause: (ms) => ms === 30_000 ? exit("drain").then(() => undefined) : Promise.resolve(),
    copies,
  };
  return { fx, did };
};

const site = { appsDir: "/opt/apps", policyScript: "/p/compose-policy.sh", blueGreenPolicyScript: "/p/blue-green-policy.sh", domain };
const run = async (start: Start) => {
  const { fx, did } = world(start);
  const outcome = await deploy(shop, "main", site, fx);
  return { ok: outcome.ok, error: outcome.error, did };
};
const green = [container("db", "db"), container("g", "web-green", "green")];

test("the next copy starts beside the live one and takes over; the worker starts once the old copy is gone", async () => {
  deepStrictEqual(await run({ live: "green", containers: green }), { ok: true, error: undefined, did: [
    "blue/green policy", "shared db", "start web-blue,cache-blue", "visitors: green, candidate", "visitors: blue", "record", "drain", "remove green", "start worker-blue",
  ] });
});

test("the first release as copies takes over from the app's own containers, which go; the database stays", async () => {
  deepStrictEqual((await run({ containers: [container("db", "db"), container("web", "web"), container("worker", "worker")] })).did, [
    "blue/green policy", "shared db", "start web-blue,cache-blue", "visitors: none, candidate", "visitors: blue", "record", "drain", "discard web,worker", "start worker-blue",
  ]);
  deepStrictEqual((await run({})).did, ["blue/green policy", "shared db", "start web-blue,cache-blue", "visitors: none, candidate", "visitors: blue", "record", "start worker-blue"]);
});

test("refused: nothing starts", async () => {
  deepStrictEqual(await run({ live: "green", containers: green, fail: "blue/green policy" }), {
    ok: false, error: "refused: two copies of this app cannot run side by side as app.yml has it", did: ["blue/green policy"],
  });
  const full = await run({ live: "green", containers: green, memory: 400 * 1_048_576 });
  deepStrictEqual(full.did, ["blue/green policy"]);
  strictEqual(full.error, "not enough memory for two copies: the new one may take 448 MiB, 400 MiB is available (blue_green.overlap: false stops the live copy first)");
});

test("a copy that does not start or does not answer goes again; visitors never leave the live one", async () => {
  const started = await run({ live: "green", containers: green, fail: "start web-blue,cache-blue" });
  strictEqual(started.error, "Up: the blue copy failed (exit 1); the live copy still answers");
  deepStrictEqual(started.did.slice(3), ["logs blue", "visitors: green", "remove blue"]);
  const unready = await run({ live: "green", containers: green, status: 503 });
  strictEqual(unready.error, "not ready: https://www.shop.example.com/healthz answered 503 from the blue copy; the live copy still answers");
  deepStrictEqual(unready.did.slice(3), ["visitors: green, candidate", "logs blue", "visitors: green", "remove blue"]);
});

test("Traefik does not follow: back to the live copy, no release recorded", async () => {
  const { ok: passed, did } = await run({ live: "green", containers: green, fail: "switch" });
  strictEqual(passed, false);
  deepStrictEqual(did.slice(-4), ["visitors: blue", "logs blue", "visitors: green", "remove blue"]);
});

test("overlap: false stops the live copy first, and leaves it stopped when the release fails", async () => {
  const blueGreen = { services: { db: "stable", worker: "single" }, overlap: false };
  deepStrictEqual((await run({ live: "green", containers: green, blueGreen, memory: 0 })).did, [
    "blue/green policy", "shared db", "replacing", "stop g", "start web-blue,cache-blue", "visitors: green, candidate", "visitors: blue", "record", "remove green", "start worker-blue",
  ]);
  const failed = await run({ live: "green", containers: green, blueGreen, fail: "start web-blue,cache-blue" });
  assert(failed.error?.includes("the app is down: the release before it was stopped for an overlap: false"));
  const again = await run({ live: "green", containers: green.map((each) => ({ ...each, state: "exited" })), fail: "start web-blue,cache-blue" });
  assert(again.error?.includes("the app is down"));
  const shared = await run({ live: "green", containers: green, blueGreen, fail: "shared db" });
  deepStrictEqual(shared.did, ["blue/green policy", "shared db"]);
});

test("what an interrupted run left goes before the next copy starts", async () => {
  deepStrictEqual((await run({ live: "green", containers: [...green, container("b", "web-blue", "blue")] })).did.slice(0, 4), ["blue/green policy", "remove blue", "shared db", "start web-blue,cache-blue"]);
});

test("an app without blue_green again: its copies go, then it starts in place", async () => {
  deepStrictEqual(await run({ live: "green", containers: green, blueGreen: null }), { ok: true, error: undefined, did: ["replacing", "visitors: none", "remove green", "up in place", "record"] });
  deepStrictEqual((await run({ containers: [container("web", "web")], blueGreen: null })).did, ["replacing", "up in place", "record"]);
});
