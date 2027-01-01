import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findings, type Facts, type Finding } from "../src/core/validation/findings.ts";
import { summary, validateView } from "../src/clients/cli/validate.ts";
import { validateJson } from "../src/clients/wire/validate.ts";
import { flat } from "../src/core/text/spans.ts";
import { gather } from "../src/core/validation/facts.ts";
import { absolutePath, fleetRoot, serverDir, serverName } from "../src/core/fleet/brand.ts";
import { must, server } from "./support.ts";

const shop = server("shop", "target: multipass\ndomain: shop.test\napps: [{name: shop, repo: https://x.test/s.git}]", {
  secrets: "admin: admin\n",
});
const gateway = server("gateway", "kind: custom\ntarget: multipass\ndomain: a.test", { secrets: "x: y\n", setup: "" });

const login = { authelia_session_secret: "s", authelia_storage_encryption_key: "k", authelia_users: { lab: { displayname: "Lab", email: "lab@x.test", password: "h", groups: ["admin"] } } } as const;

const facts = (overrides: Partial<Facts>): Facts => ({
  server: shop,
  vars: {},
  varsText: "",
  setupText: undefined,
  secrets: { kind: "readable", values: login },
  recipients: undefined,
  appConfig: { shop: { FLAG: "on" } },
  appSecrets: { shop: { kind: "readable", values: { PASSWORD: "x" } } },
  terraform: {},
  manifests: { shop: { name: "shop", compose: ["compose.yml"], routes: [{ host: "www", service: "web", port: 3000 }], secrets: ["PASSWORD"], config: ["FLAG"] } },
  ...overrides,
});

const marks = { problem: "✗", unchecked: "·", passed: "✓" } as const;
const line = (each: Finding): string => `${marks[each.result]} ${each.text}${each.hint === undefined ? "" : ` → ${each.hint}`}`;
const said = (overrides: Partial<Facts>): readonly string[] => findings(facts(overrides)).map(line);
const problems = (overrides: Partial<Facts>): readonly string[] => said(overrides).filter((each) => !each.startsWith("✓"));

test("a fleet that holds together says what it checked", () => {
  deepStrictEqual(said({}), [
    "✓ secrets.yml: 3 secrets, each a setting or used by vars.yml",
    "✓ app shop: 1 config value and 1 secret, as its app.yml asks",
  ]);
});

test("a secret is a known one, or a helper vars.yml uses", () => {
  deepStrictEqual(problems({ secrets: { kind: "readable", values: { ...login, git_token: "t", registry_read: "r" } }, varsText: "x: '{{ registry_read }}'\n" }), []);
  deepStrictEqual(problems({ secrets: { kind: "readable", values: { ...login, gti_token: "t", stray: "s" } } }), [
    "✗ secrets.yml: 'gti_token' is no secret of a platform server, and vars.yml does not use it → did you mean 'git_token'?",
    "✗ secrets.yml: 'stray' is no secret of a platform server, and vars.yml does not use it → remove it, or use it in vars.yml",
  ]);
  const own = { secrets: { kind: "readable", values: { ...login, tunnel_key: "k", tunel_psk: "p" } }, setupText: "key: '{{ tunnel_key }}' psk: '{{ tunnel_psk }}'" } as const;
  deepStrictEqual(problems(own), [
    "✗ secrets.yml: 'tunel_psk' is no secret of a platform server, and neither vars.yml nor its setup uses it → remove it, or use it in vars.yml or setup.yml",
  ]);
  deepStrictEqual(problems({ secrets: { kind: "locked", reason: "is not valid YAML", hint: "fix it" } }), [
    "· secrets.yml not checked: is not valid YAML → fix it",
  ]);
});

test("apex_redirect names a host one of the server's apps routes", () => {
  deepStrictEqual(said({ vars: { apex_redirect: "www" } }).filter((each) => each.includes("apex_redirect")), [
    "✓ apex_redirect: shop.test redirects to www.shop.test, which app routes serve",
  ]);
  deepStrictEqual(problems({ vars: { apex_redirect: "shop" } }), [
    "✗ apex_redirect: no app routes shop.shop.test, so shop.test would redirect to nothing → name a route host of one of the server's apps",
  ]);
  deepStrictEqual(problems({ vars: { apex_redirect: "www" }, manifests: {} }), [
    "· apex_redirect not checked: not every app is cloned yet → kayra apps shop clones them",
    "· app shop not checked: not cloned yet → kayra apps shop clones it",
  ]);
});

test("redirect_domains send other domains to a host one of the server's apps routes", () => {
  deepStrictEqual(said({ vars: { redirect_domains: { "shop.de": "www" } } }).filter((each) => each.includes("redirect_domains")), [
    "✓ redirect_domains.shop.de: shop.de (and www.shop.de) redirects to www.shop.test, which app routes serve",
  ]);
  deepStrictEqual(problems({ vars: { redirect_domains: { "shop.de": "shop", "www.shop.test": "www" } } }), [
    "✗ redirect_domains.shop.de: no app routes shop.shop.test, so shop.de (and www.shop.de) would redirect to nothing → name a route host of one of the server's apps",
    "✗ redirect_domains: www.shop.test is the server's own domain or under it → list only other domains; apex_redirect sends the bare domain",
  ]);
  deepStrictEqual(problems({ vars: { redirect_domains: { "shop.de": "www" } }, manifests: {} }), [
    "· redirect_domains.shop.de not checked: not every app is cloned yet → kayra apps shop clones them",
    "· app shop not checked: not cloned yet → kayra apps shop clones it",
  ]);
});

test("an app's values match what its app.yml asks for; an app without app_secrets has none", () => {
  deepStrictEqual(said({ appConfig: { shop: {} }, appSecrets: {} }), [
    "✗ apps/shop.yml: no value for FLAG, which app.yml asks for → add FLAG: … to servers/shop/apps/shop.yml",
    "✗ secrets.yml: no app_secrets.shop.PASSWORD, which app.yml asks for → kayra app secret generate shop shop PASSWORD (or app secret import)",
    "✓ secrets.yml: 3 secrets, each a setting or used by vars.yml",
  ]);
  deepStrictEqual(problems({ manifests: {} }), ["· app shop not checked: not cloned yet → kayra apps shop clones it"]);
  deepStrictEqual(problems({ manifests: { shop: { name: "other", compose: [] } } }), [
    "✗ app shop: its app.yml says name other → server.yml and app.yml must name it alike",
  ]);
});

test("a platform server needs what its login does not start without, and whole staff accounts; a custom one neither", () => {
  const without = problems({ secrets: { kind: "readable", values: { authelia_session_secret: "", authelia_users: {} } } });
  deepStrictEqual(without.map((each) => each.split(" → ")[0]), [
    "✗ secrets.yml: no authelia_session_secret: the platform's login does not start without it",
    "✗ secrets.yml: no authelia_storage_encryption_key: the platform's login does not start without it",
    "✗ secrets.yml: no authelia_users: the platform's login does not start without it",
  ]);
  strictEqual(without.every((each) => each.includes(" → Required")), true);
  strictEqual(problems({ secrets: { kind: "readable", values: { ...login, authelia_users: { sam: { name: "Sam", email: "s@x.test", password: "h", groups: ["admin"] } } } } })[0]?.startsWith("✗ secrets.yml: authelia_users.sam.displayname: "), true);
  deepStrictEqual(problems({ server: gateway, appConfig: {}, appSecrets: {}, manifests: {}, secrets: { kind: "readable", values: {} } }), []);
});

const reports = [
  { server: shop, findings: findings(facts({ appConfig: { shop: {} } })) },
  {
    server: gateway,
    findings: findings(facts({ server: gateway, appConfig: {}, appSecrets: {}, manifests: {}, secrets: { kind: "locked", reason: "locked" } })),
  },
];

test("validate: each server with its findings and what to do about them, then the summary", () => {
  deepStrictEqual(validateView(reports).map(flat), [
    "✗ shop     platform on multipass",
    "    ✗ apps/shop.yml: no value for FLAG, which app.yml asks for",
    "      → add FLAG: … to servers/shop/apps/shop.yml",
    "    ✓ secrets.yml: 3 secrets, each a setting or used by vars.yml",
    "",
    "· gateway  custom on multipass",
    "    · secrets.yml not checked: locked",
    "",
    "✗ 2 servers · 1 problem · 1 not checked",
  ]);
  strictEqual(flat(summary(reports.slice(1))), "· 1 server · no problems · 1 not checked");
  strictEqual(flat(summary([])), "✓ 0 servers · no problems");
});

test("validate --json: the documented shape", () => {
  deepStrictEqual(validateJson(reports), {
    result: "problem",
    problems: 1,
    unchecked: 1,
    servers: [
      {
        name: "shop",
        kind: "platform",
        target: "multipass",
        result: "problem",
        findings: [
          { result: "problem", text: "apps/shop.yml: no value for FLAG, which app.yml asks for", hint: "add FLAG: … to servers/shop/apps/shop.yml" },
          { result: "passed", text: "secrets.yml: 3 secrets, each a setting or used by vars.yml", hint: null },
        ],
      },
      {
        name: "gateway",
        kind: "custom",
        target: "multipass",
        result: "unchecked",
        findings: [{ result: "unchecked", text: "secrets.yml not checked: locked", hint: null }],
      },
    ],
  });
});

test("secrets.yml is encrypted to exactly the recipients .sops.yaml names for it", () => {
  deepStrictEqual(problems({ recipients: { wanted: ["age1a", "age1b"], actual: ["age1a", "age1b"] } }), []);
  deepStrictEqual(problems({ recipients: { wanted: ["age1a", "age1b"], actual: ["age1a", "age1old"] } }), [
    "✗ secrets.yml is not encrypted to age1b, which .sops.yaml names → sops updatekeys servers/shop/secrets.yml",
    "✗ secrets.yml is encrypted to age1old, which .sops.yaml no longer names → sops updatekeys servers/shop/secrets.yml, then rotate what that key could read",
  ]);
  deepStrictEqual(problems({ recipients: { wanted: undefined, actual: ["age1a"] } }), [
    "✗ secrets.yml: no creation rule in .sops.yaml matches it → add a rule whose path_regex matches it, with its age recipients",
  ]);
});

test("validate reads secrets.yml without its key: every key, each value a stand-in of its type, and its .sops.yaml rule", async (t) => {
  const encrypted = [
    "git_token: ENC[AES256_GCM,data:AA==,iv:AA==,tag:AA==,type:str]",
    "app_secrets:",
    "    shop:",
    "        PASSWORD: ENC[AES256_GCM,data:AA==,iv:AA==,tag:AA==,type:str]",
    "terraform:",
    "    hcloud_token: ENC[AES256_GCM,data:AA==,iv:AA==,tag:AA==,type:str]",
    "    servers: ENC[AES256_GCM,data:AA==,iv:AA==,tag:AA==,type:int]",
    "sops:",
    "    age:",
    "        - recipient: age1b",
    "        - recipient: age1a",
    "",
  ].join("\n");
  const dir = mkdtempSync(join(tmpdir(), "kayra-validate-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, ".sops.yaml"), "creation_rules:\n  - path_regex: ^dns/secrets\\.yml$\n    age: age1dns\n  - path_regex: ^servers/[^/]+/secrets\\.yml$\n    age: >-\n      age1b,\n      age1a\n");
  const fleetDir = fleetRoot(must(absolutePath(dir)));
  const prod = server("shop", "target: hetzner\ndomain: shop.test\napps: [{name: shop, repo: https://x.test/s.git}]", { secrets: encrypted, dir: serverDir(fleetDir, must(serverName("shop"))) });
  const gathered = await gather(fleetDir, prod);
  deepStrictEqual(gathered.secrets, { kind: "readable", values: { git_token: "(encrypted)" } });
  deepStrictEqual(gathered.appSecrets, { shop: { kind: "readable", values: { PASSWORD: "(encrypted)" } } });
  deepStrictEqual(gathered.terraform, { hcloud_token: "(encrypted)", servers: 0 });
  deepStrictEqual(gathered.recipients, { wanted: ["age1a", "age1b"], actual: ["age1a", "age1b"] });
});
