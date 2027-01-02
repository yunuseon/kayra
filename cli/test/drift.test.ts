import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { ansibleDifferences, inStep, reasonOf, tofuDifferences, type Report } from "../src/core/drift/model.ts";
import { driftView } from "../src/clients/cli/drift.ts";
import { driftJson } from "../src/clients/wire/drift.ts";
import { commitId } from "../src/core/fleet/brand.ts";
import { flat } from "../src/core/text/spans.ts";
import { must, server } from "./support.ts";

test("what the playbooks would change, as the output plugin writes it", () => {
  const lines = [
    { task: "platform › Write Traefik's config", label: "", detail: "/opt/platform/traefik/traefik.yml" },
    { task: "stacks › Start the stacks", label: "wiki", detail: "wiki-db-1: Starting" },
    { task: "common › Install packages", label: "", detail: "" },
  ].map((line) => JSON.stringify(line));
  deepStrictEqual(ansibleDifferences(`${lines.join("\n")}\n`), [
    { what: "platform › Write Traefik's config", detail: "/opt/platform/traefik/traefik.yml" },
    { what: "stacks › Start the stacks · wiki", detail: "wiki-db-1: Starting" },
    { what: "common › Install packages", detail: undefined },
  ]);
  deepStrictEqual(ansibleDifferences(""), []);
});

test("what OpenTofu would change: its planned changes, among everything else it prints", () => {
  const output = [
    "OpenTofu has been successfully initialized!",
    JSON.stringify({ "@level": "info", "@message": "module.firewall.hcloud_firewall.this: Refreshing state...", type: "refresh_start" }),
    JSON.stringify({ "@level": "info", type: "resource_drift", change: { resource: { addr: "module.firewall.hcloud_firewall.this" }, action: "update" } }),
    JSON.stringify({ "@level": "info", type: "planned_change", change: { resource: { addr: "module.firewall.hcloud_firewall.this" }, action: "update" } }),
    JSON.stringify({ "@level": "info", type: "planned_change", change: { resource: { addr: "data.hcloud_image.ubuntu" }, action: "read" } }),
  ].join("\n");
  deepStrictEqual(tofuDifferences(output), [{ what: "OpenTofu › module.firewall.hcloud_firewall.this", detail: "update" }]);
});

test("why a server was not compared: what kayra said, else tofu's error, else from Ansible's first ✗ on", () => {
  strictEqual(reasonOf("nas answers over SSH", ["    its SSH is off", ""], "noise"), "nas answers over SSH: its SSH is off");
  strictEqual(reasonOf("OpenTofu plan", [], JSON.stringify({ type: "diagnostic", "@level": "error", "@message": "Error: no token" })), "OpenTofu plan: Error: no token");
  strictEqual(reasonOf("Host layer", [], "    ▸ Bootstrap\n    ✗ docker › Start\n        no such service\n        at a\n        and more"), "Host layer: ✗ docker › Start: no such service: at a");
});

const atom = server("atom", "target: hetzner\ndomain: atom.example");
const gate = server("gate", "kind: custom\ntarget: hetzner\ndomain: gate.example", { setup: "" });
const nas = server("nas", "kind: custom\ntarget: home\ndomain: nas.example", { setup: "" });
const change = (digit: string) => ({ commit: must(commitId(digit.repeat(40))), at: 1, title: `change ${digit}` } as const);

test("the report: what differs on each server, what never reached it, and who was not asked", () => {
  const reports: readonly Report[] = [
    { server: atom, compared: { kind: "same" } },
    { server: gate, compared: { kind: "differs", differences: [{ what: "proxy › Write the routes", detail: "/opt/proxy/Caddyfile" }], undeployed: [1, 2, 3, 4].map((n) => change(String(n))) } },
    { server: nas, compared: { kind: "not-compared", reason: "its SSH is off" } },
  ];
  deepStrictEqual(driftView(reports).map(flat), [
    "✓ atom  platform on hetzner",
    "✗ gate  custom on hetzner",
    "    ~ proxy › Write the routes · /opt/proxy/Caddyfile",
    "    ! 4 changes of the fleet never deployed here, which may be all of it:",
    "        11111111 change 1",
    "        22222222 change 2",
    "        33333333 change 3",
    "        and 1 more",
    "      → kayra plan gate",
    "· nas   custom on home",
    "    not compared: its SSH is off",
    "",
    "✗ 3 servers · 1 differs from the fleet · 1 not compared",
  ]);
  strictEqual(inStep(reports), false);
  strictEqual(inStep(reports.slice(0, 1)), true);
  deepStrictEqual(driftJson(reports).servers[1], {
    name: "gate", kind: "custom", target: "hetzner", result: "differs", reason: null,
    differences: [{ what: "proxy › Write the routes", detail: "/opt/proxy/Caddyfile" }],
    undeployed: [1, 2, 3, 4].map((n) => ({ commit: String(n).repeat(40), title: `change ${String(n)}` })),
  });
});
