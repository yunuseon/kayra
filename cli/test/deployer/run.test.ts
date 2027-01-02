import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import { field } from "../../src/deployer/app.ts";
import { deploy, type Effects } from "../../src/deployer/runs/run.ts";
import { err, ok } from "../../src/lib/result.ts";
import { commit, digest, noCopies, shop } from "./support.ts";

const bundle = {
  sha: commit("a"),
  images: [{ variable: "WEB_IMAGE", ref: `localhost:5000/shop/web:0123456789ab@${digest}` }],
  compose: [{ path: "compose.yml", content: "services: {}\n" }],
  routes: [{ host: "www", service: "web", port: 3000 }],
};

/** What `docker compose config` answers for the bundle's files. */
const config = JSON.stringify({ services: { web: { image: "localhost:5000/shop/web:0123456789ab", networks: { default: null } } } });

/** A world that records what the run did; `fail` names the step that exits non-zero. */
const world = (overrides: Partial<Effects> = {}, fail?: string): { readonly fx: Effects; readonly did: readonly string[] } => {
  // eslint-disable-next-line functional/prefer-immutable-types -- the fake world's recorder
  const did: string[] = [];
  const note = (entry: string): void => {
    // eslint-disable-next-line functional/immutable-data -- the fake world's recorder
    did.push(entry);
  };
  const fx: Effects = {
    log: () => undefined,
    resolve: () => Promise.resolve(ok(commit("a"))),
    prepare: () => Promise.resolve(ok(bundle)),
    runtime: {
      config: (request) => {
        note(`config${Object.keys(request.env).length > 0 ? " +secrets" : ""}`);
        return Promise.resolve({ code: fail === "config" ? 1 : 0, stdout: config });
      },
      up: (request) => {
        note(`up${Object.keys(request.env).length > 0 ? " +secrets" : ""}`);
        return Promise.resolve({ code: fail === "up" ? 1 : 0, stdout: "" });
      },
    },
    policy: (_app, _script, _domain, _bundle, _cwd, resolved) => {
      note(`policy <${resolved}`);
      return Promise.resolve({ code: fail === "policy" ? 1 : 0, stdout: "" });
    },
    secrets: () => ok({ DATABASE_PASSWORD: "pw" }),
    workdir: () => Promise.resolve("/tmp/run"),
    writeRoutes: (_, content) => {
      const written: unknown = JSON.parse(content);
      const services = typeof written === "object" && written !== null ? field(written, "services") : undefined;
      note(`routes ${typeof services === "object" && services !== null ? Object.keys(services).join(",") : "?"}`);
      return Promise.resolve();
    },
    record: (_, sha, images) => {
      note(`record ${sha.slice(0, 1)} ${images.trim()}`);
      return Promise.resolve();
    },
    diskFree: () => 10_000_000_000,
    lastRelease: () => undefined,
    logs: () => {
      note("logs");
      return Promise.resolve({ code: 0, stdout: "" });
    },
    replacing: () => {
      note("replacing");
      return Promise.resolve();
    },
    status: (_, __, context, state) => {
      note(`${context} ${state}`);
      return Promise.resolve();
    },
    probe: (url) => {
      note(`probe ${url}`);
      return Promise.resolve(200);
    },
    pause: () => Promise.resolve(),
    copies: noCopies,
    ...overrides,
  };
  return { fx, did };
};

const site = { appsDir: "/opt/apps", policyScript: "/p/compose-policy.sh", blueGreenPolicyScript: "/p/blue-green-policy.sh", domain: "shop.example.com" };

test("a deploy: build, admission on the resolved config, up, readiness, record, statuses", async () => {
  const { fx, did } = world();
  deepStrictEqual(await deploy(shop, "main", site, fx), { ok: true, sha: commit("a"), urls: ["https://www.shop.example.com/"], checks: [{ url: "https://www.shop.example.com/", status: 200, ok: true }] });
  deepStrictEqual(did, [
    "kayra/build pending",
    "kayra/build success",
    "kayra/deploy pending",
    "config +secrets",
    `policy <${config}`,
    "replacing",
    "routes web",
    "up +secrets",
    "probe https://www.shop.example.com/",
    `record a WEB_IMAGE=localhost:5000/shop/web:0123456789ab@${digest}`,
    "kayra/deploy success",
  ]);
});

test("refused by the policy: nothing starts, nothing is recorded", async () => {
  const { fx, did } = world({}, "policy");
  deepStrictEqual(await deploy(shop, "main", site, fx), { ok: false, sha: commit("a"), error: "refused by the compose policy" });
  deepStrictEqual(did.slice(-3), ["config +secrets", `policy <${config}`, "kayra/deploy failure"]);
});

test("up fails: what ran was being replaced, and that is noted before it starts; no release", async () => {
  const { fx, did } = world({}, "up");
  deepStrictEqual(await deploy(shop, "main", site, fx), { ok: false, sha: commit("a"), error: "Up failed (exit 1)" });
  deepStrictEqual(did.slice(-5), ["replacing", "routes web", "up +secrets", "logs", "kayra/deploy failure"]);
});

test("a failed build never reaches deploy", async () => {
  const { fx, did } = world({ prepare: () => Promise.resolve(err("buildctl failed")) });
  deepStrictEqual(await deploy(shop, "main", site, fx), { ok: false, sha: commit("a"), error: "build: buildctl failed" });
  deepStrictEqual(did, ["kayra/build pending", "kayra/build failure"]);
});

test("a bundle for another app's images fails the build", async () => {
  const { fx, did } = world({
    prepare: () => Promise.resolve(ok({ ...bundle, images: [{ variable: "WEB_IMAGE", ref: `localhost:5000/other/web:0123456789ab@${digest}` }] })),
  });
  deepStrictEqual((await deploy(shop, "main", site, fx)).ok, false);
  deepStrictEqual(did, ["kayra/build pending", "kayra/build failure"]);
});

test("an unknown ref: no commit, no status", async () => {
  const { fx, did } = world({ resolve: () => Promise.resolve(err("nope is no branch or tag")) });
  deepStrictEqual(await deploy(shop, "nope", site, fx), { ok: false, error: "nope is no branch or tag" });
  deepStrictEqual(did, []);
});

test("a route to a service the admitted config lacks: no routes written, nothing starts", async () => {
  const { fx, did } = world({ prepare: () => Promise.resolve(ok({ ...bundle, routes: [{ host: "www", service: "api", port: 3000 }] })) });
  deepStrictEqual(await deploy(shop, "main", site, fx), { ok: false, sha: commit("a"), error: "route to api: no such service in the compose files" });
  deepStrictEqual(did.slice(-3), ["config +secrets", `policy <${config}`, "kayra/deploy failure"]);
});

/** A probe answering each URL from a script of statuses, the last one repeating. */
const answering = (script: Readonly<Record<string, readonly number[]>>) => {
  const asked = new Map<string, number>();
  return (url: string) => {
    const times = asked.get(url) ?? 0;
    // eslint-disable-next-line functional/immutable-data -- the fake world's counter
    asked.set(url, times + 1);
    const statuses = script[url] ?? [200];
    return Promise.resolve(statuses[Math.min(times, statuses.length - 1)] ?? 0);
  };
};

test("readiness waits out Traefik's 404 and a backend's 502, then passes", async () => {
  const { fx } = world({ probe: answering({ "https://www.shop.example.com/": [404, 502, 200] }) });
  deepStrictEqual((await deploy(shop, "main", site, fx)).checks, [{ url: "https://www.shop.example.com/", status: 200, ok: true }]);
});

test("without a check path, an app's own 404 counts once Traefik has had time", async () => {
  const { fx } = world({ probe: answering({ "https://www.shop.example.com/": [404] }) });
  deepStrictEqual((await deploy(shop, "main", site, fx)).ok, true);
});

test("a check path must answer 2xx or 3xx; a route that never does fails the run, and no release is recorded", async () => {
  const routes = [{ host: "www", service: "web", port: 3000, check: "/healthz" }, { host: "www", path: "/api", service: "web", port: 3000 }];
  const { fx, did } = world({
    prepare: () => Promise.resolve(ok({ ...bundle, routes })),
    probe: answering({ "https://www.shop.example.com/healthz": [404], "https://www.shop.example.com/api": [503] }),
  });
  const outcome = await deploy(shop, "main", site, fx);
  deepStrictEqual(outcome, {
    ok: false,
    sha: commit("a"),
    error: "not ready: https://www.shop.example.com/healthz answered 404; https://www.shop.example.com/api answered 503",
    urls: ["https://www.shop.example.com/"],
    checks: [
      { url: "https://www.shop.example.com/healthz", status: 404, ok: false },
      { url: "https://www.shop.example.com/api", status: 503, ok: false },
    ],
  });
  deepStrictEqual(did.slice(-2), ["logs", "kayra/deploy failure"]);
});

/** Two commits: `a` fails as told, `b` is the newest release on record. */
const withLast = (failsAt: "up" | "ready" | "both", before: Readonly<Record<string, unknown>> = {}) => {
  const old = { ...bundle, sha: commit("b"), images: [{ variable: "WEB_IMAGE", ref: `localhost:5000/shop/web:bbbbbbbbbbbb@${digest}` }], ...before };
  const now = { sha: commit("a") };
  const isNew = () => now.sha === commit("a");
  return world({
    lastRelease: () => commit("b"),
    prepare: (_, sha) => {
      // eslint-disable-next-line functional/immutable-data -- the fake world's state
      now.sha = sha;
      return Promise.resolve(ok(sha === commit("a") ? bundle : old));
    },
    runtime: {
      config: () => Promise.resolve({ code: 0, stdout: config }),
      up: () => Promise.resolve({ code: failsAt === "both" || (failsAt === "up" && isNew()) ? 1 : 0, stdout: "" }),
    },
    probe: () => Promise.resolve(failsAt === "ready" && isNew() ? 503 : 200),
  });
};

test("a release that does not start gives way to the last good one, which is recorded as what runs; the run still failed", async () => {
  const { fx, did } = withLast("up");
  deepStrictEqual(await deploy(shop, "main", site, fx), { ok: false, sha: commit("a"), error: "Up failed (exit 1); bbbbbbb, the last good release, runs again" });
  deepStrictEqual(did.slice(-7), ["routes web", "logs", `policy <${config}`, "replacing", "routes web", `record b WEB_IMAGE=localhost:5000/shop/web:bbbbbbbbbbbb@${digest}`, "kayra/deploy failure"]);
});

test("a release that starts but does not answer gives way too, and is never recorded", async () => {
  const { fx, did } = withLast("ready");
  const outcome = await deploy(shop, "main", site, fx);
  deepStrictEqual(outcome.error, "not ready: https://www.shop.example.com/ answered 503; bbbbbbb, the last good release, runs again");
  deepStrictEqual(outcome.checks, [{ url: "https://www.shop.example.com/", status: 503, ok: false }]);
  deepStrictEqual(did.filter((entry) => entry.startsWith("record")), [`record b WEB_IMAGE=localhost:5000/shop/web:bbbbbbbbbbbb@${digest}`]);
});

test("the last good release does not come up either: the run says so, and tries no third", async () => {
  const { fx, did } = withLast("both");
  deepStrictEqual((await deploy(shop, "main", site, fx)).error, "Up failed (exit 1); bbbbbbb, the last good release, did not come back: Up failed (exit 1)");
  deepStrictEqual(did.filter((entry) => entry === "replacing").length, 2);
});

test("overlap: false on the last good release: it is not started on data the failed one may have changed", async () => {
  const { fx, did } = withLast("up", { blue_green: { overlap: false, services: {} } });
  const { error } = await deploy(shop, "main", site, fx);
  deepStrictEqual(error?.includes("did not come back: it has overlap: false"), true, error);
  deepStrictEqual(did.filter((entry) => entry === "replacing").length, 1);
});

test("the release on record is the one that failed (its config changed): nothing else to go back to", async () => {
  const { fx, did } = world({ lastRelease: () => commit("a") }, "up");
  deepStrictEqual((await deploy(shop, "main", site, fx)).error, "Up failed (exit 1)");
  deepStrictEqual(did.filter((entry) => entry === "replacing").length, 1);
});

test("refused before anything stopped: what runs is left alone", async () => {
  const { fx, did } = world({ lastRelease: () => commit("b") }, "policy");
  deepStrictEqual((await deploy(shop, "main", site, fx)).error, "refused by the compose policy");
  deepStrictEqual(did.includes("replacing"), false);
});

test("a full disk: refused before anything is built or stopped", async () => {
  const { fx, did } = world({ diskFree: () => 300 * 1_048_576 });
  const { ok: passed, error } = await deploy(shop, "main", site, fx);
  deepStrictEqual([passed, error?.startsWith("the server's disk is full: 300 MiB free")], [false, true]);
  deepStrictEqual(did, ["kayra/build failure"]);
});
