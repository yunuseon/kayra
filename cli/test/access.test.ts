import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { kindOf, onlyListed, operatorsIn, sshFrom, type Access } from "../src/core/access/model.ts";
import { accessView } from "../src/clients/cli/access.ts";
import { accessJson } from "../src/clients/wire/access.ts";
import { flat } from "../src/core/text/spans.ts";
import { parseServer } from "../src/core/fleet/parse.ts";
import { files, server } from "./support.ts";

const anna = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBonDCEqaRUs/jdr1D5jR5s43iUs0slifyn20SbSJU+F";
const ben = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBy/LxZk1CNE3+xgdsNCtYYAQwMC7Y6Vzad1vaofiOYd";
const annas = "SHA256:uDsX5Kl5QW+XYpFLGzvvJ55kVRYXiUBq4ECZnFX0qhA";

const atom = server("atom", "target: hetzner\ndomain: atom.example");
const gate = server("gate", "kind: custom\ntarget: hetzner\ndomain: gate.example", { setup: "" });
const lab = server("lab", "target: multipass\ndomain: lab.test");

const locked = ["every", "sshd permitrootlogin no", "sshd passwordauthentication no", "sshd authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2", "sshd authorizedkeyscommand none", "sshd trustedusercakeys none"];
const printed = (...lines: readonly string[]) => [...locked, ...lines].join("\n");

test("operators: one key or several each, known by their fingerprints as ssh-keygen prints them", () => {
  const operators = operatorsIn({ anna: `${anna} anna@laptop`, ben: [ben, anna] });
  deepStrictEqual(operators?.map(({ name }) => name), ["anna", "ben", "ben"]);
  strictEqual(operators[0]?.fingerprint, annas);
  strictEqual(operatorsIn(undefined), undefined);
});

test("vars.yml takes public keys only: no private key, no options before one", () => {
  const withOperators = (value: string) => parseServer(files("atom", "target: hetzner\ndomain: atom.example", { vars: `operators:\n  anna: ${value}\n` }));
  strictEqual(withOperators(anna).ok, true);
  strictEqual(withOperators(`[${anna}, ${ben} ben@home]`).ok, true);
  for (const refused of [`'${["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ")}'`, `'command="sh" ${anna}'`, '"{{ lookup(1) }}"', "[]"]) {
    const answer = withOperators(refused);
    match(answer.ok ? "taken" : answer.error, /operators/);
  }
});

test("the keys of a server: whose each is, options and comments aside, root's only where root logs in", () => {
  const operators = operatorsIn({ anna }) ?? [];
  const output = printed(`key deploy ${anna} anna`, `key deploy from="10.0.0.1" ${ben} old laptop`, "key deploy # a note", `key root ${ben} first`, "key backup ");
  const ssh = sshFrom(atom, output, operators);
  deepStrictEqual(ssh.kind === "read" && ssh.keys.map(({ account, name, comment }) => [account, name, comment]), [["deploy", "anna", "anna"], ["deploy", undefined, "old laptop"]]);
  const rooted = sshFrom(atom, output.replace("permitrootlogin no", "permitrootlogin without-password"), operators);
  strictEqual(rooted.kind === "read" && rooted.keys.length, 3);
  const vm = sshFrom(lab, printed(`key ubuntu ${ben}`), operators);
  strictEqual(vm.kind === "read" && vm.keys[0]?.name, "Multipass");
});

test("what opens an account beside keys: passwords, certificates, keys from elsewhere", () => {
  const output = ["sshd permitrootlogin no", "sshd passwordauthentication yes", "sshd trustedusercakeys /etc/ssh/ca.pub", "sshd authorizedkeyscommand /usr/bin/keys", "sshd authorizedkeysfile /etc/keys/%u"].join("\n");
  const ssh = sshFrom(atom, output, []);
  deepStrictEqual(ssh.kind === "read" && [ssh.everyAccount, ssh.others], [false, ["a password", "a certificate signed by /etc/ssh/ca.pub", "keys from /usr/bin/keys", "keys in /etc/keys/%u"]]);
});

const read = (on: Access["server"], listed: boolean, ...lines: readonly string[]): Access => ({
  server: on, listed, ssh: sshFrom(on, printed(...lines), listed ? (operatorsIn({ anna }) ?? []) : []), secrets: { keys: ["age1a"], unnamed: [] }, staff: [],
});

test("the report: whom the fleet names, whom it does not, and what was not read", () => {
  const good: Access = { ...read(atom, true, `key deploy ${anna}`), staff: ["anna"] };
  const extra: Access = { ...read(gate, true, `key deploy ${anna}`, `key deploy ${ben} old@laptop`), secrets: { keys: ["age1a", "age1old"], unnamed: ["age1old"] } };
  const unread: Access = { ...read(gate, true), ssh: { kind: "unread", reason: "no answer" } };
  deepStrictEqual([good, extra, unread, read(atom, false, `key deploy ${ben} old@laptop`)].map(kindOf), ["listed", "extra", "unknown", "unknown"]);
  strictEqual(onlyListed([good]), true);
  strictEqual(onlyListed([good, unread]), false);
  deepStrictEqual(accessView([good, extra]).map(flat), [
    "✓ atom  platform on hetzner",
    "    SSH      anna as deploy",
    "    secrets  age1a",
    "    login    anna",
    "✗ gate  custom on hetzner",
    "    SSH      anna as deploy",
    "    SSH      ✗ old@laptop as deploy · SHA256:w/7Enei597xB88ogEhnpunul08k5QNoe5QsbPDbzPOk: not an operator",
    "    secrets  age1a",
    "    secrets  ✗ age1old: not in .sops.yaml",
    "",
    "Not seen here: accounts at the hosting provider, the git forge and DNS, and the tokens they gave out.",
    "✗ 2 servers · 1 with someone the fleet does not name",
  ]);
  const [, json] = accessJson([good, extra]).servers;
  deepStrictEqual([json?.result, json?.ssh?.keys.map(({ operator }) => operator), json?.secrets], ["extra", ["anna", null], [{ key: "age1a", named: true }, { key: "age1old", named: false }]]);
});
