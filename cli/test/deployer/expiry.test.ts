import { deepStrictEqual, ok as assert, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { App } from "../../src/deployer/app.ts";
import { validity, type Answered, type Ask, type Validity } from "../../src/deployer/forges/forge.ts";
import type { Alert, Notifier } from "../../src/deployer/forges/notify.ts";
import { checkExpiry, find, gatherExpiry, type Item } from "../../src/deployer/runs/expiry.ts";
import { err, ok } from "../../src/lib/result.ts";
import { name } from "./support.ts";

const now = Date.parse("2027-01-02T08:00:00Z");
const day = 86_400_000;
const until = (days: number): Validity => ({ kind: "until", at: now + days * day });

const answering = (status: number, given: { readonly header?: string; readonly json?: unknown } = {}): Ask => () =>
  Promise.resolve<Answered>({ status, header: (header) => (header === "github-authentication-token-expiration" ? given.header : undefined), json: given.json });
const nothing: Ask = () => Promise.resolve(undefined);

test("GitHub names a token's end in a header, GitLab in its answer, a Forgejo's has none; 401 is refused", async () => {
  deepStrictEqual(await validity("github", "", "t", answering(200, { header: "2027-09-29 22:00:00 UTC" })), { kind: "until", at: Date.parse("2027-09-29T22:00:00Z") });
  deepStrictEqual(await validity("github", "", "t", answering(200)), { kind: "lasting" });
  deepStrictEqual(await validity("github", "", "t", answering(200, { header: "soon" })), { kind: "unknown", why: "its end is no date" });
  deepStrictEqual(await validity("gitlab", "https://gitlab.com", "t", answering(200, { json: { expires_at: "2027-03-01" } })), { kind: "until", at: Date.parse("2027-03-01T00:00:00Z") });
  deepStrictEqual(await validity("gitlab", "https://gitlab.com", "t", answering(200, { json: { expires_at: null } })), { kind: "lasting" });
  deepStrictEqual(await validity("forgejo", "https://git.example", "t", answering(200)), { kind: "lasting" });
  deepStrictEqual(await validity("forgejo", "https://git.example", "t", answering(403)), { kind: "lasting" });
  const kinds = ["github", "gitlab", "forgejo"] as const;
  deepStrictEqual(await Promise.all(kinds.map((kind) => validity(kind, "https://x", "t", answering(401)))), kinds.map(() => ({ kind: "refused" })));
  deepStrictEqual(await Promise.all(kinds.map((kind) => validity(kind, "https://x", "t", nothing))), kinds.map(() => ({ kind: "unknown", why: "no answer" })));
  deepStrictEqual(await validity("github", "", "t", answering(502)), { kind: "unknown", why: "HTTP 502" });
});

const item = (...validities: readonly Validity[]): Item => ({ name: "git_token", warnDays: 14, renew: "Renew it.", entries: validities.map((valid, i) => ({ what: `token ${String(i)}`, validity: valid })) });

test("due inside its days, and for the last time at three; what did not answer leaves alerts alone", () => {
  strictEqual(find(item(until(14)), now).kind, "fine");
  deepStrictEqual(find(item(until(13.9)), now), { kind: "due", last: false, entries: item(until(13.9)).entries });
  const last = find(item(until(20), until(2)), now);
  assert(last.kind === "due" && last.last && last.entries.length === 1);
  const refused = find(item({ kind: "refused" }), now);
  assert(refused.kind === "due" && refused.last);
  strictEqual(find(item({ kind: "unknown", why: "no answer" }, { kind: "lasting" }), now).kind, "unsure");
  strictEqual(find(item({ kind: "unknown", why: "no answer" }, until(5)), now).kind, "due");
  strictEqual(find(item(), now).kind, "fine");
});

/* eslint-disable functional/immutable-data, functional/prefer-immutable-types -- what the fake notifier was told */
const told = (sends = true) => {
  const alerts: Alert[] = [];
  const resolved: string[] = [];
  const lines: string[] = [];
  const notifier: Notifier = {
    raise: (alert) => { alerts.push(alert); return Promise.resolve(sends ? ok(undefined) : err("ntfy: 500")); },
    resolve: (key) => { resolved.push(key); return Promise.resolve(ok(undefined)); },
  };
  return { alerts, resolved, lines, to: { server: "shop-prod", notifier, now, log: (line: string) => { lines.push(line); } } };
};
/* eslint-enable functional/immutable-data, functional/prefer-immutable-types */

test("an alert says what ends when and what to do; the one for the last days has a key of its own", async () => {
  const early = told();
  deepStrictEqual(await checkExpiry([item(until(12), until(300))], early.to, false), { ok: true });
  strictEqual(early.alerts[0]?.key, "_expiry.git_token");
  strictEqual(early.alerts[0].title, "shop-prod: token 0 runs out on 2027-01-14, in 12 days");
  assert(early.alerts[0].body.includes("Renew it.") && early.alerts[0].body.includes("kayra job shop-prod expiry"));
  strictEqual(early.lines.length, 2);
  const gone = told();
  await checkExpiry([item(until(-1), { kind: "refused" }, until(0.5))], gone.to, false);
  strictEqual(gone.alerts[0]?.key, "_expiry.git_token.last");
  strictEqual(gone.alerts[0].title, "shop-prod: token 0 ran out on 2027-01-01, and 2 more");
  assert(gone.alerts[0].body.includes("token 1 is refused") && gone.alerts[0].body.includes("token 2 runs out on 2027-01-02, within a day"));
});

test("a renewed token resolves both alerts; no answer and a dry run touch none; an alert that is not sent is logged", async () => {
  const renewed = told();
  await checkExpiry([item(until(90))], renewed.to, false);
  deepStrictEqual(renewed.resolved, ["_expiry.git_token", "_expiry.git_token.last"]);
  const unsure = told();
  await checkExpiry([item({ kind: "unknown", why: "no answer" })], unsure.to, false);
  deepStrictEqual([unsure.alerts, unsure.resolved, unsure.lines], [[], [], ["token 0: not known (no answer)"]]);
  const dry = told();
  await checkExpiry([item(until(1))], dry.to, true);
  deepStrictEqual([dry.alerts, dry.lines.length], [[], 1]);
  const mute = told(false);
  await checkExpiry([item(until(1))], mute.to, false);
  strictEqual(mute.lines.at(-1), "(alert not sent: ntfy: 500)");
});

const app = (called: string, repo: string): App => ({ name: name(called), repo, ref: "main", path: ".", hosts: [`${called}.shop.test`], secrets: [], databases: [] });

test("git_token is asked of each forge the apps live on, Renovate's tokens only where it runs, and every host's certificate is read", async () => {
  // eslint-disable-next-line functional/prefer-immutable-types -- the URLs the fake was asked
  const asked: string[] = [];
  const world = {
    // eslint-disable-next-line functional/immutable-data -- the URLs the fake was asked
    ask: ((url) => { asked.push(url); return Promise.resolve({ status: 200, header: () => undefined, json: {} }); }) satisfies Ask,
    token: (key: string) => `${key}-value`,
    certificate: (host: string) => Promise.resolve(host === "www.shop.test" ? until(4) : until(60)),
  };
  const apps = [app("www", "https://github.com/o/www.git"), app("api", "https://github.com/o/api.git"), app("crm", "https://gitlab.com/g/crm.git")];
  const env = { RENOVATE_PLATFORM: "forgejo", RENOVATE_ENDPOINT: "http://forgejo:3000/api/v1", RENOVATE_GITHUB_COM_TOKEN: "x" };
  const items = await gatherExpiry(apps, { domain: "shop.test", server: "shop-prod", renovate: {}, env }, world);
  deepStrictEqual(asked, ["https://api.github.com/rate_limit", "https://gitlab.com/api/v4/personal_access_tokens/self", "http://forgejo:3000/api/v1/user", "https://api.github.com/rate_limit"]);
  deepStrictEqual(items.map(({ entries }) => entries.length), [2, 1, 1, 6]);
  const certificates = items.find((each) => each.name === "certificates");
  assert(certificates !== undefined);
  const found = find(certificates, now);
  assert(found.kind === "due" && !found.last && found.entries[0]?.what === "the certificate of www.shop.test");
  const monitored = await gatherExpiry([], { domain: "shop.test", server: "shop-prod", renovate: undefined, env: { PLATFORM_MONITOR: "true" } }, world);
  deepStrictEqual(monitored.at(-1)?.entries.map(({ what }) => what), ["auth", "deploy", "traefik", "status"].map((host) => `the certificate of ${host}.shop.test`));
  const without = await gatherExpiry([], { domain: "shop.test", server: "shop-prod", renovate: undefined, env }, world);
  deepStrictEqual(without.map(({ entries }) => entries.length), [0, 0, 0, 3]);
});
