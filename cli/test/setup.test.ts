import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { absolutePath, kayraRoot, kayraVersion } from "../src/core/fleet/brand.ts";
import { deploy, preview, setup } from "../src/core/recipes/host.ts";
import { verbose } from "../src/core/recipes/steps.ts";
import { render } from "../src/core/plan/describe.ts";
import { loginSecrets, must, root, server } from "./support.ts";

const engine = { kayra: kayraRoot(must(absolutePath("/kayra"))), fleet: root, version: must(kayraVersion("0.19.0")) };
const home = "target: home\ndomain: forge.test";
const mkcert = (vars: string): boolean =>
  render(must(setup(engine, server("forge", home, { vars })))).some((line) => line.includes("certs.sh"));

test("setup makes mkcert certs for a home platform server, unless its certificates come by DNS-01", () => {
  strictEqual(mkcert(""), true);
  strictEqual(mkcert("acme_dns: hetzner\n"), false);
});

test("--verbose gives every playbook Ansible's own output and -v, and leaves the other steps as they are", () => {
  const plan = must(setup(engine, server("forge", home, { vars: "acme_dns: hetzner\n" })));
  const changed = verbose(plan)
    .map((step, index) => [step, plan[index]] as const)
    .filter(([after, before]) => JSON.stringify(after) !== JSON.stringify(before))
    .map(([after]) => (after.kind === "run" ? [after.argv.slice(0, 2), after.env["ANSIBLE_STDOUT_CALLBACK"]] : after.kind));
  deepStrictEqual(changed, [[["ansible-playbook", "-v"], "default"], [["ansible-playbook", "-v"], "default"]]);
});

test("a server's playbooks: its kind's, its own, then kayra's finish; only its own sees the fleet's roles", () => {
  const playbooks = (descriptor: string, setupYml: string | undefined) =>
    must(setup(engine, server("box", descriptor, { setup: setupYml }))).flatMap((step) =>
      step.kind === "run" && step.argv[0] === "ansible-playbook" ? [[step.argv[3], step.env["ANSIBLE_ROLES_PATH"]]] : []);
  const ofKayra = (name: string) => [`/kayra/ansible/playbooks/${name}.yml`, undefined];
  const own = ["/fleet/servers/box/setup.yml", "/fleet/roles:/kayra/ansible/roles"];
  deepStrictEqual(playbooks(home, undefined), [ofKayra("platform"), ofKayra("finish")]);
  deepStrictEqual(playbooks(home, "x"), [ofKayra("platform"), own, ofKayra("finish")]);
  deepStrictEqual(playbooks(`kind: custom\n${home}`, "x"), [own, ofKayra("finish")]);
});

test("the last host playbook records the kayra that runs it, and verify knows which that is", () => {
  const forge = server("forge", home, { vars: "acme_dns: hetzner\n" });
  const playbooks = [must(setup(engine, forge)), must(preview(engine, forge))].map((plan) =>
    plan.flatMap((step) => (step.kind === "run" && step.argv[0] === "ansible-playbook" ? [step.argv.includes("kayra_version=0.19.0")] : [])),
  );
  deepStrictEqual(playbooks, [[false, true], [false, true]]);
  const verify = must(deploy(engine, forge)).at(-1);
  deepStrictEqual(verify?.kind === "run" ? verify.env["KAYRA_VERSION"] : undefined, "0.19.0");
});

test("a server without its login's secrets is not set up, nor previewed: the secrets are named", () => {
  const bare = server("shop", "target: multipass\ndomain: shop.test", { secrets: "authelia_session_secret: s\n" });
  const refused = "servers/shop/secrets.yml: no authelia_storage_encryption_key, authelia_users: the platform's login does not start without them (kayra validate shop says what each is)";
  deepStrictEqual([setup(engine, bare), preview(engine, bare)], [{ ok: false, error: refused }, { ok: false, error: refused }]);
});

test("no playbook runs for a server its inventory.ini does not name; a preview of one not provisioned says so", () => {
  const plan = must(setup(engine, server("forge", home)));
  const guard = plan.findIndex((step) => step.kind === "check" && step.label === "forge is in its inventory.ini");
  strictEqual(guard >= 0 && guard < plan.findIndex((step) => step.kind === "run" && step.argv[0] === "ansible-playbook"), true);
  const fresh = must(preview(engine, server("shop", "target: multipass\ndomain: shop.test", { secrets: loginSecrets, inventory: undefined })));
  strictEqual(fresh.some((step) => step.kind === "run" && step.argv[0] === "ansible-playbook"), false);
  deepStrictEqual(fresh.at(-1), { kind: "note", text: "shop is not provisioned yet (no inventory.ini): there is no host to preview kayra setup on." });
});
