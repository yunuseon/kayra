import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { absolutePath, domain, fleetRoot, kayraRoot, kayraVersion, serverName } from "../src/core/fleet/brand.ts";
import { passwordHash } from "../src/core/fleet-init/plan.ts";
import { loadFleet } from "../src/core/fleet/load.ts";
import { render } from "../src/core/plan/describe.ts";
import { fleetInit } from "../src/core/recipes/fleet-init.ts";
import { setup } from "../src/core/recipes/host.ts";
import { findings } from "../src/core/validation/findings.ts";
import { gather } from "../src/core/validation/facts.ts";
import { must } from "./support.ts";

const scratch = (t: { readonly after: (done: () => void) => void }): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kayra-init-")));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
};
const helper = join(import.meta.dirname, "../../bin/kayra-fleet-init.js");
const init = (root: string): { readonly status: number | null; readonly stdout: string; readonly stderr: string } =>
  spawnSync(process.execPath, [helper, JSON.stringify({ root, server: "lab", domain: "lab.test" })], { encoding: "utf8" });

test("what kayra init writes is a fleet that loads, validates without a problem and can be set up", async (t) => {
  const root = join(scratch(t), "fleet");
  const made = init(root);
  strictEqual(made.status, 0, made.stderr);
  const at = must(absolutePath(root));
  const fleet = must(loadFleet(fleetRoot(at)));
  deepStrictEqual(fleet.servers.map((each) => [each.name, each.kind, each.target, each.domain]), [["lab", "platform", "multipass", "lab.test"]]);
  const [lab] = fleet.servers;
  if (lab === undefined) throw new Error("no server");
  deepStrictEqual(findings(await gather(fleet.root, lab)).filter((each) => each.result !== "passed"), []);
  strictEqual(setup({ kayra: kayraRoot(must(absolutePath("/kayra"))), fleet: fleet.root, version: must(kayraVersion("1.2.3")) }, lab).ok, true);
});

test("its secrets are fresh each time, private, never said, and git sees none of them", (t) => {
  const dir = scratch(t);
  const secrets = ["a", "b"].map((name) => {
    const made = init(join(dir, name));
    const text = readFileSync(join(dir, name, "servers/lab/secrets.yml"), "utf8");
    const password = /password (\S+)\n/.exec(text)?.[1] ?? "";
    strictEqual(password.length, 24);
    strictEqual(`${made.stdout}${made.stderr}`.includes(password), false);
    const hash = /password: "([^"]+)"/.exec(text)?.[1] ?? "";
    const salt = Buffer.from((hash.split("$")[3] ?? "").replaceAll(".", "+"), "base64").toString("hex");
    strictEqual(passwordHash(password, salt), hash);
    return text;
  });
  strictEqual(secrets[0] === secrets[1], false);
  strictEqual(statSync(join(dir, "a/servers/lab/secrets.yml")).mode & 0o777, 0o600);
  ["servers/lab/keys/lab_ed25519", "servers/lab/terraform/terraform.tfstate", "servers/lab/terraform/terraform.tfstate.backup", "servers/lab/inventory.ini", ".cache/certs/key.pem"].forEach((file) => {
    mkdirSync(join(dir, "a", file, ".."), { recursive: true });
    writeFileSync(join(dir, "a", file), "secret");
  });
  deepStrictEqual(execFileSync("git", ["-C", join(dir, "a"), "ls-files", "--others", "--exclude-standard"], { encoding: "utf8" }).trim().split("\n"), [
    ".gitignore", "package.json", "servers/defaults.yml", "servers/lab/server.yml", "servers/lab/terraform/main.tf", "servers/lab/vars.yml",
  ]);
});

test("a repository that is there keeps its files; a fleet, or a directory inside one, is refused", (t) => {
  const dir = scratch(t);
  execFileSync("git", ["init", "--quiet", dir]);
  writeFileSync(join(dir, "package.json"), '{"name": "mine"}');
  writeFileSync(join(dir, ".gitignore"), "mine\n");
  strictEqual(init(dir).status, 0);
  strictEqual(readFileSync(join(dir, "package.json"), "utf8"), '{"name": "mine"}');
  strictEqual(readFileSync(join(dir, ".gitignore"), "utf8").startsWith("mine\n\n# Written by kayra init"), true);
  [dir, join(dir, "servers/lab")].forEach((inside) => {
    const again = init(inside);
    deepStrictEqual([again.status, again.stderr], [1, `${dir} is a fleet already; another server is another folder in its servers/\n`]);
  });
  const other = scratch(t);
  mkdirSync(join(other, "servers/lab"), { recursive: true });
  writeFileSync(join(other, "servers/lab/server.yml"), "mine");
  deepStrictEqual([init(other).stderr, existsSync(join(other, "package.json"))], ["servers/lab/server.yml exists already; move it away to start a fleet here\n", false]);
});

test("the plan: the files, then this kayra pinned by npm in that directory, whatever lies above it", () => {
  const plan = fleetInit({ kayra: kayraRoot(must(absolutePath("/kayra"))), fleet: fleetRoot(must(absolutePath("/new"))), version: must(kayraVersion("1.2.3")) }, must(absolutePath("/new")), must(serverName("lab")), must(domain("lab.test")));
  deepStrictEqual(render(plan).slice(2, 4), [
    `run      ${process.execPath} /kayra/bin/kayra-fleet-init.js '{"root":"/new","server":"lab","domain":"lab.test"}'`,
    "run      npm install --prefix /new --save-dev --save-exact --no-audit --no-fund @yunuseon/kayra@1.2.3",
  ]);
});
