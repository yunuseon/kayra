import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absolutePath, fleetRoot } from "../src/core/fleet/brand.ts";
import { rolesUsed } from "../src/core/fleet/load.ts";
import { history as gitHistory, titleOf } from "../src/core/adapters/git.ts";
import { coveredPaths } from "../src/core/status/waiting.ts";
import { failure } from "../src/core/adapters/network.ts";
import { isMachine, type Look, type Reach } from "../src/core/status/model.ts";
import { look } from "../src/core/status/look.ts";
import { statusJson } from "../src/clients/wire/status.ts";
import { statusView } from "../src/clients/cli/status.ts";
import { unreadable } from "../src/core/adapters/opentofu.ts";
import type { History, Network, Tofu } from "../src/core/status/ports.ts";
import { err, map, ok, type Result } from "../src/lib/result.ts";
import { flat } from "../src/core/text/spans.ts";
import { settle } from "../src/core/status/updates.ts";
import { fleet, must, server } from "./support.ts";
import { commitId, kayraVersion, milliseconds } from "../src/core/fleet/brand.ts";

const hetzner = (name: string, apps = "") =>
  server(name, `target: hetzner\ndomain: ${name}.example${apps}`, { inventory: undefined });

// A storage box at home: a hand-written inventory, and a terraform/ holding its backup's storage box.
const nas = server("nas", "kind: custom\ntarget: home\ndomain: home.example", { setup: "" });
const forge = server("forge", "target: home\ndomain: forge.example", {
  hasTerraform: false,
  inventory: "[servers]\nforge ansible_host=192.0.2.3 ansible_port=2222 ansible_user=deploy\n",
});
const shop = hetzner("shop", "\napps: [{name: shop, repo: https://x.test/s.git}, {name: blog, repo: https://x.test/b.git}]");
const fresh = hetzner("fresh");
const broken = hetzner("broken");

const states: Readonly<Record<string, ReturnType<Tofu["state"]>>> = {
  shop: Promise.resolve(ok(["module.server.hcloud_firewall.this", "module.server.hcloud_server.this"])),
  fresh: Promise.resolve(ok([])),
  broken: Promise.resolve(err("tofu init needed")),
  nas: Promise.resolve(ok(["hcloud_storage_box.backup"])),
};

const tofu: Tofu = {
  state: (dir) => states[dir.split("/").at(-2) ?? ""] ?? Promise.resolve(err("asked for the wrong server")),
  output: (_dir, name) => Promise.resolve(name === "server_ip" ? "203.0.113.10" : undefined),
};

const answers: Readonly<Record<string, Reach>> = {
  "192.0.2.9:22": { kind: "refused" },
  "192.0.2.3:2222": { kind: "open", ms: milliseconds(3) },
  "203.0.113.10:22": { kind: "open", ms: milliseconds(31) },
};

const pin = must(kayraVersion("0.19.0"));

/** The network as it answers here; forge's version file holds what `recorded` says, and only forge is asked for it. */
const probed = (recorded: Promise<Result<string, string>>, commits: { readonly setup: string; readonly apps: string } = { setup: "", apps: "" }): Network => ({
  connect: (host, port) => Promise.resolve(answers[`${host}:${String(port)}`] ?? { kind: "no-answer" }),
  get: (url) =>
    Promise.resolve(
      url === "https://auth.shop.example/api/health"
        ? { kind: "answered", status: 200, ms: milliseconds(84) }
        : { kind: "bad-certificate", code: "DEPTH_ZERO_SELF_SIGNED_CERT" },
    ),
  run: () => Promise.resolve(err("nothing runs for status")),
  read: async (inventory, paths) => {
    deepStrictEqual(paths, ["/opt/kayra/version", "/opt/kayra/setup-commit", "/opt/kayra/apps-commit"]);
    return inventory.host === "192.0.2.3" && inventory.port === "2222" ? map(await recorded, (version) => [version, commits.setup, commits.apps]) : err("asked the wrong server");
  },
});

const asked = probed(Promise.resolve(ok("0.19.0\n")));

const id = (digit: string) => must(commitId(digit.repeat(40)));

/** main as it is here: one change after the setup commit, two after the apps', one of them the same. */
const merged: History = {
  base: () => Promise.resolve({ ref: "refs/remotes/origin/main", fetched: true }),
  since: (commit) =>
    Promise.resolve(
      commit === id("a") ? ok([{ commit: id("1"), at: 10, title: "Traefik 3.8 (#7)" }])
      : commit === id("b") ? ok([{ commit: id("2"), at: 20, title: "blog: a new domain (#8)" }, { commit: id("1"), at: 10, title: "Traefik 3.8 (#7)" }])
      : commit === id("c") ? ok([])
      : err(`its commit ${commit.slice(0, 8)} is not in this checkout`),
    ),
};

const seen = (network: Network | undefined, history: History = merged): Promise<readonly Look[]> => {
  const { initial, updates } = look(fleet(broken, forge, fresh, nas, shop), pin, tofu, network, history);
  return settle(initial, updates);
};

const plain = (looks: readonly Look[], offline = false, room = Infinity): readonly string[] =>
  statusView(looks, { frame: "*", room, offline }).map(flat);

test("the address comes from the inventory where there is one, else from OpenTofu's state, if it holds a machine", async () => {
  deepStrictEqual(
    (await seen(undefined)).map((each) => [each.server.name, each.machine]),
    [
      ["broken", { kind: "unreadable", reason: "tofu init needed" }],
      ["forge", { kind: "found", address: "192.0.2.3", from: "inventory" }],
      ["fresh", { kind: "not-provisioned" }],
      ["nas", { kind: "found", address: "192.0.2.9", from: "inventory" }],
      ["shop", { kind: "found", address: "203.0.113.10", from: "opentofu" }],
    ],
  );
});

test("a machine is a server OpenTofu created, not a storage box or a data source", () => {
  deepStrictEqual(
    ["hcloud_server.this", "module.buildsVm.multipass_instance.this", "module.s.hcloud_server.this[0]", "hcloud_storage_box.backup", "data.hcloud_server.x"].map(
      isMachine,
    ),
    [true, true, true, false, false],
  );
});

test("status: one table, the probes as they answered; an SSH that refuses is off", async () => {
  deepStrictEqual(plain(await seen(asked)), [
    "SERVER  KIND      TARGET   DOMAIN          ADDRESS           SSH        HTTPS           KAYRA   WAITING     APPS",
    "broken  platform  hetzner  broken.example  state unreadable  –          untrusted cert  –       –",
    "forge   platform  home     forge.example   192.0.2.3         open 3ms   untrusted cert  0.19.0  unrecorded",
    "fresh   platform  hetzner  fresh.example   not provisioned   –          untrusted cert  –       –",
    "nas     custom    home     home.example    192.0.2.9         off                        –       –",
    "shop    platform  hetzner  shop.example    203.0.113.10      open 31ms  200 84ms        –       –           shop, blog",
    "",
    "  ✗ broken: OpenTofu's state could not be read: tofu init needed",
    "    → tofu -chdir=servers/broken/terraform init",
  ]);
});

test("--offline: no probes, and no columns for them", async () => {
  const looks = await seen(undefined);
  strictEqual(
    looks.every((each) => each.ssh.kind === "skipped"),
    true,
  );
  deepStrictEqual(plain(looks, true).slice(0, 2), [
    "SERVER  KIND      TARGET   DOMAIN          ADDRESS           APPS",
    "broken  platform  hetzner  broken.example  state unreadable",
  ]);
});

test("while the answers come, their cells spin; on a narrow terminal the apps, then the domains, are cut", () => {
  const { initial } = look(fleet(nas, shop), pin, tofu, asked, merged);
  deepStrictEqual(plain(initial), [
    "SERVER  KIND      TARGET   DOMAIN        ADDRESS          SSH        HTTPS      KAYRA   WAITING    APPS",
    "nas     custom    home     home.example  192.0.2.9        *                     *       *        ",
    "shop    platform  hetzner  shop.example  *                *          *          *       *          shop, blog",
  ]);
  deepStrictEqual(plain(initial, false, 105).slice(1), [
    "nas     custom    home     home.example  192.0.2.9        *                     *       *        ",
    "shop    platform  hetzner  shop.example  *                *          *          *       *          shop,…",
  ]);
  deepStrictEqual(plain(initial, false, 89).slice(1), [
    "nas     custom    home     home.…  192.0.2.9        *                     *       *        ",
    "shop    platform  hetzner  shop.…  *                *          *          *       *          sho…",
  ]);
});

test("status --json: the documented shape", async () => {
  const looks = await seen(asked);
  deepStrictEqual(statusJson(looks).servers[4], {
    name: "shop",
    kind: "platform",
    target: "hetzner",
    domain: "shop.example",
    apps: ["shop", "blog"],
    machine: { state: "found", address: "203.0.113.10", from: "opentofu", reason: null },
    ssh: { port: 22, state: "open", ms: 31, error: null },
    https: { url: "https://auth.shop.example/api/health", state: "answered", status: 200, ms: 84, error: null },
    kayra: { pin: "0.19.0", state: "skipped", version: null, error: null },
    waiting: { state: "skipped", changes: [], fetched: null, error: null },
  });
  deepStrictEqual(statusJson(looks).servers[1]?.kayra, { pin: "0.19.0", state: "recorded", version: "0.19.0", error: null });
  deepStrictEqual(statusJson(looks).servers[3]?.https, null);
  deepStrictEqual(statusJson(looks).servers[0]?.machine, { state: "unreadable", address: null, from: null, reason: "tofu init needed" });
});

test("status: which kayra set each server up, read over SSH where it is open and the inventory says how; another than the pin is marked with it", async () => {
  const forgeSays = async (recorded: Promise<Result<string, string>>) => plain(await seen(probed(recorded))).filter((line) => line.includes("forge"));
  deepStrictEqual(await forgeSays(Promise.resolve(ok("0.18.0\n"))), [
    "forge   platform  home     forge.example   192.0.2.3         open 3ms   untrusted cert  0.18.0 → 0.19.0  unrecorded",
  ]);
  deepStrictEqual(await forgeSays(Promise.resolve(ok(""))), [
    "forge   platform  home     forge.example   192.0.2.3         open 3ms   untrusted cert  unrecorded → 0.19.0  unrecorded",
  ]);
  deepStrictEqual(await forgeSays(Promise.resolve(err("deploy@192.0.2.3: Permission denied (publickey)."))), [
    "forge   platform  home     forge.example   192.0.2.3         open 3ms   untrusted cert  unreadable  unreadable",
    "  ✗ forge: which kayra set it up could not be read: deploy@192.0.2.3: Permission denied (publickey).",
  ]);
  deepStrictEqual((await seen(probed(Promise.resolve(ok("latest\n")))))[1]?.kayra, { kind: "unreadable", reason: "'latest' is not a version" });
  // An SSH that is off (nas), and an address from OpenTofu with no inventory to log in with (shop): nothing asked.
  deepStrictEqual(
    (await seen(asked)).map((each) => [each.server.name, each.kayra.kind]),
    [["broken", "skipped"], ["forge", "recorded"], ["fresh", "skipped"], ["nas", "skipped"], ["shop", "skipped"]],
  );
});

test("status: the merged changes a server has not received, by the commits its setup and its apps run recorded", async () => {
  const forgeWith = async (setup: string, apps: string, history: History = merged) => seen(probed(Promise.resolve(ok("0.19.0")), { setup, apps }), history);
  const behind = await forgeWith(`${id("a")}\n`, `${id("b")}\n`);
  deepStrictEqual(plain(behind).slice(2, 3), ["forge   platform  home     forge.example   192.0.2.3         open 3ms   untrusted cert  0.19.0  2 changes"]);
  deepStrictEqual(plain(behind).filter((line) => /^ {2,}/.test(line)).slice(2), [
    "  ! forge: 2 changes merged, not on the server yet",
    "      22222222 blog: a new domain (#8)",
    "      11111111 Traefik 3.8 (#7)",
    "    → kayra deploy forge",
  ]);
  deepStrictEqual(statusJson(behind).servers[1]?.waiting, {
    state: "known", fetched: true, error: null,
    changes: [{ commit: id("2"), title: "blog: a new domain (#8)" }, { commit: id("1"), title: "Traefik 3.8 (#7)" }],
  });
  deepStrictEqual((await forgeWith(id("c"), id("c")))[1]?.waiting, { kind: "known", changes: [], fetched: true });
  // Its apps never registered since servers record it, or set up by an older kayra: nothing is claimed.
  deepStrictEqual((await forgeWith(id("c"), ""))[1]?.waiting, { kind: "unrecorded" });
  deepStrictEqual((await forgeWith(id("d"), id("c")))[1]?.waiting, { kind: "unreadable", reason: "its commit dddddddd is not in this checkout" });
  const stale = await forgeWith(id("c"), id("c"), { ...merged, base: () => Promise.resolve({ ref: "refs/remotes/origin/main", fetched: false }) });
  strictEqual(plain(stale).at(-1), "  ! origin did not answer: compared with the main this checkout last fetched");
});

test("the roles a setup.yml uses, those they use in turn, and no role whose name only begins like one", () => {
  const roles = [{ name: "edge", text: "" }, { name: "edge-proxy", text: "include_role: {name: certs}" }, { name: "certs", text: "" }, { name: "wireguard", text: "" }];
  deepStrictEqual(rolesUsed("roles: [edge-proxy]", roles), ["edge-proxy", "certs"]);
});

test("a merge goes by its pull request's name, wherever the forge wrote it", () => {
  strictEqual(titleOf("Merge pull request 'Update caddy' (#340) from renovate/caddy into main", ""), "Update caddy (#340)");
  strictEqual(titleOf("Merge pull request #41 from example/route", "gate: a route\n\nmore"), "gate: a route (#41)");
  strictEqual(titleOf("Merge branch 'route' into 'main'", "gate: a route\n\nSee merge request example/fleet!41"), "gate: a route");
  strictEqual(titleOf("gate: a route", "why"), "gate: a route");
});

test("git: one change per merged pull request, only in what the server runs; what origin has counts, fetched first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-history-"));
  const git = (repo: string, ...args: readonly string[]): string =>
    execFileSync("git", ["-C", join(dir, repo), "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const change = (path: string, title: string): void => {
    mkdirSync(join(dir, "work", path, ".."), { recursive: true });
    writeFileSync(join(dir, "work", path), title);
    git("work", "add", "-A");
    git("work", "commit", "-qm", title);
  };
  try {
    mkdirSync(join(dir, "work"));
    git("work", "init", "-q", "-b", "main");
    change("servers/defaults.yml", "start");
    execFileSync("git", ["clone", "-q", join(dir, "work"), join(dir, "fleet")]);
    const start = must(commitId(git("work", "rev-parse", "HEAD")));
    git("work", "switch", "-qc", "pr");
    change("servers/gate/vars.yml", "first half");
    change("servers/gate/vars.yml", "second half");
    git("work", "switch", "-q", "main");
    git("work", "merge", "-q", "--no-ff", "-m", "gate: a new route (#1)", "pr");
    change("servers/other/vars.yml", "another server");
    change("servers/gate/terraform/main.tf", "its terraform");
    change("roles/proxy/tasks/main.yml", "a role it uses");
    change("roles/else/tasks/main.yml", "a role it does not");
    const gate = server("gate", "kind: custom\ntarget: hetzner\ndomain: gate.example", { setup: "", roles: ["proxy"] });
    const history = gitHistory(fleetRoot(must(absolutePath(join(dir, "fleet")))), 10_000);
    const base = await history.base();
    deepStrictEqual(base, { ref: "refs/remotes/origin/main", fetched: true });
    deepStrictEqual(must(await history.since(start, base, coveredPaths(gate).setup)).map(({ title }) => title), ["a role it uses", "gate: a new route (#1)"]);
    strictEqual((await history.since(id("d"), base, ["servers"])).ok, false);
    git("fleet", "remote", "set-url", "origin", join(dir, "gone"));
    strictEqual((await history.base()).fetched, false);
    git("fleet", "remote", "remove", "origin");
    deepStrictEqual(await history.base(), { ref: "HEAD", fetched: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed connection, by Node's error code", () => {
  deepStrictEqual(
    ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND", "CERT_HAS_EXPIRED", "ECONNRESET"].map((code) => failure(code).kind),
    ["refused", "no-answer", "unreachable", "unknown-host", "bad-certificate", "failed"],
  );
});

test("tofu's error, in a few words", () => {
  strictEqual(
    unreadable(
      "╷\n│ Error: Required plugins are not installed\n│\n│ The installed provider plugins are not consistent … run \"tofu init\".\n╵\n",
    ),
    "tofu init needed",
  );
  strictEqual(unreadable("╷\n│ Error: Failed to load state: permission denied\n╵\n"), "Failed to load state: permission denied");
  strictEqual(unreadable(""), "tofu failed");
});
