import { forgeRepo, type Kind } from "../../lib/forge-repo.ts";
import { typed } from "../../lib/typed.ts";
import type { App } from "../app.ts";
import { validity, type Ask, type Validity } from "../forges/forge.ts";
import type { Notifier } from "../forges/notify.ts";
import type { Env, Outcome } from "./run.ts";

/**
 * The daily look at what runs out: the platform's tokens, asked of the forge
 * that issued them, and the certificates Traefik serves. Traefik renews a
 * certificate weeks before its end, so one that is nearly over was not renewed.
 */
export type Entry = { readonly what: string; readonly validity: Validity };

/** One alert's worth: a token, or all the certificates, since what stops one from being renewed stops the others. */
export type Item = {
  readonly name: "git_token" | "renovate_token" | "renovate_github_com_token" | "certificates";
  readonly warnDays: number;
  readonly renew: string;
  readonly entries: readonly Entry[];
};

const day = 86_400_000;
const tokenDays = 14;
/** As the monitor's own check (monitor-endpoints.sh). */
const certificateDays = 10;
/** A second alert when it gets serious: the first one may be long forgotten. */
const lastDays = 3;

const daysLeft = (at: number, now: number) => Math.floor((at - now) / day);

const inDays = (days: number) => (days === 0 ? "within a day" : days === 1 ? "in 1 day" : `in ${String(days)} days`);

const says = ({ what, validity: valid }: Entry, now: number) => {
  switch (valid.kind) {
    case "until": {
      const date = new Date(valid.at).toISOString().slice(0, 10);
      const days = daysLeft(valid.at, now);
      return days < 0 ? `${what} ran out on ${date}` : `${what} runs out on ${date}, ${inDays(days)}`;
    }
    case "refused":
      return `${what} is refused: it ran out or was revoked`;
    case "lasting":
      return `${what} works and names no end`;
    case "unknown":
      return `${what}: not known (${valid.why})`;
  }
};

const within = (valid: Validity, days: number, now: number) => valid.kind === "refused" || (valid.kind === "until" && daysLeft(valid.at, now) < days);

export type Finding =
  | { readonly kind: "fine" }
  /** Something did not answer: an open alert stays, none is opened. */
  | { readonly kind: "unsure" }
  | { readonly kind: "due"; readonly last: boolean; readonly entries: readonly Entry[] };

export const find = (item: Item, now: number) => {
  const due = item.entries.filter((entry) => within(entry.validity, item.warnDays, now));
  if (due.length > 0) return typed<Finding>({ kind: "due", last: due.some((entry) => within(entry.validity, lastDays, now)), entries: due });
  return typed<Finding>({ kind: item.entries.some((entry) => entry.validity.kind === "unknown") ? "unsure" : "fine" });
};

/** `kayra verify` notes alerts with this prefix where it fails on any other: what they name still works. */
const keyOf = (item: Item, last: boolean) => `_expiry.${item.name}${last ? ".last" : ""}`;

type Told = { readonly server: string; readonly notifier: Notifier; readonly now: number; readonly log: (line: string) => void };

const tell = async (item: Item, { server, notifier, now, log }: Told) => {
  const finding = find(item, now);
  const lines = finding.kind === "due" ? finding.entries.map((entry) => says(entry, now)) : [];
  const [first = ""] = lines;
  const sent = finding.kind === "due"
    ? [await notifier.raise({
        key: keyOf(item, finding.last),
        title: `${server}: ${first}${lines.length > 1 ? `, and ${String(lines.length - 1)} more` : ""}`,
        body: `${lines.join("\n")}\n\n${item.renew}\n\nChecked every day; kayra job ${server} expiry checks now.`,
      })]
    : finding.kind === "fine"
      ? [await notifier.resolve(keyOf(item, false), "No longer about to run out."), await notifier.resolve(keyOf(item, true), "No longer about to run out.")]
      : [];
  sent.forEach((result) => { if (!result.ok) log(`(alert not sent: ${result.error})`); });
};

/** Logs every entry, and raises or resolves each item's alert; a dry run only logs. */
export const checkExpiry = async (items: readonly Item[], told: Told, dryRun: boolean) => {
  items.flatMap((item) => item.entries).forEach((entry) => { told.log(says(entry, told.now)); });
  if (!dryRun) await items.reduce((before, item) => before.then(() => tell(item, told)), Promise.resolve());
  return typed<Outcome>({ ok: true });
};

export type ExpiryWorld = {
  readonly ask: Ask;
  readonly token: (name: string) => string;
  /** What Traefik serves for a host. */
  readonly certificate: (host: string) => Promise<Validity>;
};

export type ExpirySettings = { readonly domain: string; readonly server: string; readonly renovate: unknown; readonly env: Env };

type Issuer = { readonly kind: Kind; readonly origin: string };

const kinds: Readonly<Record<string, Kind>> = { github: "github", gitlab: "gitlab", forgejo: "forgejo", gitea: "forgejo" };
const origins: Readonly<Record<string, string>> = { github: "https://github.com", gitlab: "https://gitlab.com" };

/** The platform's hosts, each with a certificate of its own (hosts.conf): `status` only where the server runs a monitor. */
const platformHosts = (env: Env) => typed<readonly string[]>(["auth", "deploy", "traefik", ...(env["PLATFORM_MONITOR"] === "true" ? ["status"] : [])]);

/** Everything that can run out here. A token that is not set, or nothing uses, has no entry, which resolves its alerts. */
export const gatherExpiry = async (apps: readonly App[], s: ExpirySettings, world: ExpiryWorld) => {
  const renewed = (name: string) => `A new one goes into ${name} in the server's secrets.yml, or wherever its setup.yml takes it from; then kayra setup ${s.server}.`;
  const issued = async (name: string, token: string, issuers: readonly Issuer[]) =>
    typed<readonly Entry[]>(await Promise.all(token === "" ? [] : issuers.map(async ({ kind, origin }) =>
      typed<Entry>({ what: `${name} at ${new URL(origin).host}`, validity: await validity(kind, origin, token, world.ask) }))));
  const repos = apps.flatMap((app) => typed<readonly Issuer[]>([forgeRepo(app.repo)].filter((repo) => repo !== undefined)));
  const forges = repos.filter((repo, i) => repos.findIndex((other) => other.origin === repo.origin) === i);
  const platform = s.env["RENOVATE_PLATFORM"] ?? "github";
  const endpoint = (s.env["RENOVATE_ENDPOINT"] ?? "").replace(/(\/api\/v\d+)?\/*$/, "");
  const renovates = s.renovate !== undefined;
  const hosts = [...platformHosts(s.env).map((host) => `${host}.${s.domain}`), ...new Set(apps.flatMap((app) => app.hosts))];
  return typed<readonly Item[]>([
    { name: "git_token", warnDays: tokenDays, renew: `The platform clones the apps and posts commit statuses with it. ${renewed("git_token")}`, entries: await issued("git_token", world.token("GIT_TOKEN"), forges) },
    {
      name: "renovate_token",
      warnDays: tokenDays,
      renew: `Renovate opens its pull requests with it. ${renewed("renovate_token")}`,
      entries: await issued("renovate_token", renovates ? world.token("RENOVATE_TOKEN") : "", [{ kind: kinds[platform] ?? "forgejo", origin: endpoint === "" ? origins[platform] ?? "https://github.com" : endpoint }]),
    },
    {
      name: "renovate_github_com_token",
      warnDays: tokenDays,
      renew: `Renovate looks up versions on GitHub with it. ${renewed("renovate_github_com_token")}`,
      entries: await issued("renovate_github_com_token", renovates ? s.env["RENOVATE_GITHUB_COM_TOKEN"] ?? "" : "", [{ kind: "github", origin: "https://github.com" }]),
    },
    {
      name: "certificates",
      warnDays: certificateDays,
      renew: "Traefik renews certificates by itself, weeks before their end, and did not. Its log on the server says why: cd /opt/platform && docker compose logs traefik",
      entries: await Promise.all(hosts.map(async (host) => typed<Entry>({ what: `the certificate of ${host}`, validity: await world.certificate(host) }))),
    },
  ]);
};
