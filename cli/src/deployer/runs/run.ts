import { err, ok, type Result } from "../../lib/result.ts";
import type { App } from "../app.ts";
import type { Sha } from "../brand.ts";
import { imagesEnv, parseBundle, type Bundle } from "../build/bundle.ts";
import type { BlueGreen } from "../build/blue-green.ts";
import type { ComposeRequest, ComposeRuntime } from "../build/compose.ts";
import { describeRoutes, readinessUrl, routesOverride, type Route } from "../build/routes.ts";
import { deployCopies, leaveCopies, type CopyEffects } from "./blue-green.ts";
import type { Check } from "./records.ts";
import type { Context, State } from "../forges/forge.ts";
import { typed } from "../../lib/typed.ts";

export type Env = Readonly<Record<string, string>>;
export type Exit = { readonly code: number; readonly stdout: string };

/** Everything a run does to the world, so the run itself can be tested with fakes. */
export type Effects = {
  readonly log: (line: string) => void;
  /** A branch, tag or full commit id to the commit it names, asked of the builder. */
  readonly resolve: (app: App, ref: string) => Promise<Result<Sha, string>>;
  /** The builder's bundle for that commit, unchecked; its log lines go to `log`. */
  readonly prepare: (app: App, commit: Sha) => Promise<Result<unknown, string>>;
  readonly runtime: ComposeRuntime;
  readonly policy: (app: App, script: string, domain: string, bundle: Bundle, cwd: string, resolved: string) => Promise<Exit>;
  readonly secrets: (app: App) => Result<Env, string>;
  /** A fresh directory holding the bundle's compose files and images.env (compose.ts says where). */
  readonly workdir: (bundle: Bundle, images: string) => Promise<string>;
  /** The platform's routes file, written into that directory once the app's files are admitted. */
  readonly writeRoutes: (cwd: string, content: string) => Promise<void>;
  readonly record: (app: App, commit: Sha, images: string) => Promise<void>;
  /** What the server's disk still takes, in bytes. */
  readonly diskFree: () => number;
  /** The newest release on record: what ran last and was ready. */
  readonly lastRelease: (app: App) => Sha | undefined;
  /** The last lines of the app's containers, into the run's log: a failed release's are gone once another replaces it. */
  readonly logs: (app: App) => Promise<Exit>;
  /** Noted before what runs now is stopped or replaced, so a run that fails from here on, or dies, has said so. */
  readonly replacing: () => Promise<void>;
  readonly status: (app: App, commit: Sha, context: Context, state: State, description: string) => Promise<void>;
  /** The HTTP status a GET of the URL gets through Traefik, redirects not followed; 0 if nothing answered. */
  readonly probe: (url: string) => Promise<number>;
  readonly pause: (ms: number) => Promise<void>;
  /** What only an app with `blue_green` needs, and one that has just given it up. */
  readonly copies: CopyEffects;
};

/** Where a run deploys: the apps' directory, the policies that admit them, the server's domain. */
export type Site = { readonly appsDir: string; readonly policyScript: string; readonly blueGreenPolicyScript: string; readonly domain: string };

export type Outcome = {
  readonly ok: boolean;
  readonly sha?: Sha;
  readonly error?: string;
  readonly urls?: readonly string[];
  readonly checks?: readonly Check[];
};

/** A build, its push and its pull need room, and a disk that fills up in between takes the running apps with it. */
export const roomNeeded = 1_073_741_824;

/** How often, and how far apart, a URL is asked before it counts as not ready: a minute. */
const tries = 30;
const apart = 2_000;
/** Traefik answers 404 until it has seen the new containers; without a check path, a 404 counts only after this many tries. */
const routerGrace = 5;

/**
 * Whether a URL is ready. With a check path: 2xx or 3xx. Without one, the
 * app owes no particular answer, only one below 500.
 */
const passes = (status: number, strict: boolean, attempt: number) =>
  strict ? status >= 200 && status < 400 : status > 0 && status < 500 && (status !== 404 || attempt >= routerGrace);

const probeUntil = async (fx: Effects, url: string, strict: boolean, attempt = 1): Promise<Check> => {
  const status = await fx.probe(url);
  if (passes(status, strict, attempt)) return { url, status, ok: true };
  if (attempt >= tries) return { url, status, ok: false };
  await fx.pause(apart);
  return probeUntil(fx, url, strict, attempt + 1);
};

/** Each route asked through Traefik, once per URL; a URL some route gave a check path for is held to it. */
const readiness = async (routes: readonly Route[], domain: string, fx: Effects) => {
  const urls = [...new Set(routes.map((route) => readinessUrl(route, domain)))];
  const strict = (url: string) => routes.some((route) => route.check !== undefined && readinessUrl(route, domain) === url);
  if (urls.length > 0) fx.log(`── Ready? ${urls.join(", ")}`);
  const checks = await Promise.all(urls.map((url) => probeUntil(fx, url, strict(url))));
  checks.forEach((check) => {
    fx.log(`${check.ok ? "ready" : "NOT READY"}  ${check.url}  ${check.status === 0 ? "no answer" : String(check.status)}`);
  });
  return Object.freeze(checks);
};

/** Where the app answers: each routed host once. */
const appUrls = (routes: readonly Route[], domain: string) =>
  Object.freeze([...new Set(routes.map((route) => `https://${route.host}.${domain}/`))]);

const notReady = (checks: readonly Check[]) =>
  checks
    .filter((check) => !check.ok)
    .map((check) => `${check.url} ${check.status === 0 ? "did not answer" : `answered ${String(check.status)}`}`)
    .join("; ");

const step = async (fx: Effects, label: string, effect: () => Promise<Exit>) => {
  fx.log(`── ${label}`);
  const exit = await effect();
  return exit.code === 0 ? ok<string>(exit.stdout) : err(`${label} failed (exit ${String(exit.code)})`);
};

/** Why a release did not come up, in full and in the few words a commit status takes; `replaced` once what ran before it was being stopped. */
type Failure = { readonly why: string; readonly short: string; readonly replaced: boolean; readonly checks: readonly Check[] };
type Landed = Result<readonly Check[], Failure>;

const unchanged = (why: string) => err<Failure>({ why, short: why, replaced: false, checks: [] });

/** Starts what was admitted in the place of what runs, and records it once it answers: a release on record was ready. */
const replaceInPlace = async (request: ComposeRequest & { readonly app: App; readonly bundle: Bundle }, routes: string, site: Site, fx: Effects, record: () => Promise<void>) => {
  const { app, bundle, cwd } = request;
  const failed = async (why: string, short = why, checks: readonly Check[] = []) => {
    fx.log("── The last lines of its containers");
    await fx.logs(app);
    return typed<Landed>(err({ why, short, replaced: true, checks }));
  };
  await fx.replacing();
  const left = await leaveCopies(app, fx);
  if (!left.ok) return failed(left.error);
  await fx.writeRoutes(cwd, routes);
  const started = await step(fx, "Up", () => fx.runtime.up(request));
  if (!started.ok) return failed(started.error);
  const checks = await readiness(bundle.routes, site.domain, fx);
  const unready = notReady(checks);
  if (unready !== "") return failed(`not ready: ${unready}`, "Not ready", checks);
  await record();
  return typed<Landed>(ok(checks));
};

/** The next copy beside the live one; it is asked again by its public names once visitors reach it. */
const replaceByCopy = async (spec: BlueGreen, request: ComposeRequest & { readonly app: App; readonly bundle: Bundle }, resolved: string, site: Site, fx: Effects, record: () => Promise<void>) => {
  const { app, bundle } = request;
  const switched = await deployCopies(app, spec, bundle, resolved, request, site, fx, record);
  if (!switched.ok) return typed<Landed>(unchanged(switched.error));
  const checks = await readiness(bundle.routes, site.domain, fx);
  const unready = notReady(checks);
  return typed<Landed>(unready === "" ? ok(checks) : err({ why: `running, but not ready: ${unready}`, short: "Not ready", replaced: false, checks }));
};

/**
 * Admission, then up: the compose config of the commit being deployed must
 * pass the policy before anything starts, and what it checked is what runs,
 * with the routes the platform writes from it.
 */
const deployBundle = async (app: App, bundle: Bundle, site: Site, fx: Effects) => {
  const images = imagesEnv(bundle);
  const secrets = fx.secrets(app);
  if (!secrets.ok) return typed<Landed>(unchanged(secrets.error));
  const cwd = await fx.workdir(bundle, images);
  const request = { app, appsDir: site.appsDir, bundle, cwd, env: secrets.value };
  const resolved = await step(fx, "Admission: compose config", () => fx.runtime.config(request));
  if (!resolved.ok) return typed<Landed>(unchanged(resolved.error));
  const admitted = await step(fx, "Admission: policy", () => fx.policy(app, site.policyScript, site.domain, bundle, cwd, resolved.value));
  if (!admitted.ok) return typed<Landed>(unchanged("refused by the compose policy"));
  fx.log(`── Routes: ${describeRoutes(bundle.routes)}`);
  const record = () => fx.record(app, bundle.sha, images);
  if (bundle.blueGreen !== undefined) return replaceByCopy(bundle.blueGreen, request, resolved.value, site, fx, record);
  const routes = routesOverride(app.name, site.domain, bundle.routes, resolved.value);
  return routes.ok ? replaceInPlace(request, routes.value, site, fx, record) : typed<Landed>(unchanged(routes.error));
};

const short = (sha: Sha) => sha.slice(0, 7);

/**
 * After a release that replaced the one before it and did not come up: the
 * newest release on record, deployed again as `kayra app rollback` would.
 * Undefined where there is none to go back to. An app whose releases cannot
 * share their data (`overlap: false`) stays down: the failed one may have
 * migrated it, and only a person can say whether the old code lives with that.
 */
const returnToLast = async (app: App, failed: Sha, site: Site, fx: Effects) => {
  const last = fx.lastRelease(app);
  if (last === undefined || last === failed) return undefined;
  fx.log(`── Returning to ${last}, the last good release`);
  const raw = await fx.prepare(app, last);
  const bundle = raw.ok ? parseBundle(app.name, last, raw.value) : raw;
  const down = (why: string) => `${short(last)}, the last good release, did not come back: ${why}`;
  if (!bundle.ok) return down(bundle.error);
  if (bundle.value.blueGreen?.overlap === false) return down("it has overlap: false, so its code may not live with what the failed release did to the data");
  const landed = await deployBundle(app, bundle.value, site, fx);
  return landed.ok ? `${short(last)}, the last good release, runs again` : down(landed.error.why);
};

/**
 * One deploy: the ref to a commit, its images built where missing (kayra/build),
 * then admitted and started (kayra/deploy). Each phase posts its status on the
 * commit; a failed build never reaches deploy. A release that replaced the one
 * before it and did not come up gives way to it again; the run still failed.
 */
export const deploy = async (app: App, ref: string, site: Site, fx: Effects) => {
  fx.log(`Deploying ${app.name} at ${ref}`);
  const commit = await fx.resolve(app, ref);
  if (!commit.ok) {
    fx.log(commit.error);
    return typed<Outcome>({ ok: false, error: commit.error });
  }
  const sha = commit.value;
  fx.log(`── ${ref} is ${sha}`);

  const free = fx.diskFree();
  if (free < roomNeeded) {
    const error = `the server's disk is full: ${String(Math.floor(free / 1_048_576))} MiB free, a deploy needs ${String(roomNeeded / 1_048_576)} (kayra job <server> gc clears old images)`;
    fx.log(error);
    await fx.status(app, sha, "kayra/build", "failure", "The server's disk is full");
    return typed<Outcome>({ ok: false, sha, error });
  }

  await fx.status(app, sha, "kayra/build", "pending", "Building images");
  const raw = await fx.prepare(app, sha);
  const bundle = raw.ok ? parseBundle(app.name, sha, raw.value) : raw;
  if (!bundle.ok) {
    fx.log(bundle.error);
    await fx.status(app, sha, "kayra/build", "failure", "Build failed");
    return typed<Outcome>({ ok: false, sha, error: `build: ${bundle.error}` });
  }
  await fx.status(app, sha, "kayra/build", "success", "Images built");

  await fx.status(app, sha, "kayra/deploy", "pending", "Deploying");
  const deployed = await deployBundle(app, bundle.value, site, fx);
  const urls = appUrls(bundle.value.routes, site.domain);
  if (!deployed.ok) {
    const { why, short: brief, replaced, checks } = deployed.error;
    fx.log(why);
    const then = replaced ? await returnToLast(app, sha, site, fx) : undefined;
    if (then !== undefined) fx.log(then);
    await fx.status(app, sha, "kayra/deploy", "failure", brief);
    return typed<Outcome>({ ok: false, sha, error: then === undefined ? why : `${why}; ${then}`, ...(checks.length === 0 ? {} : { urls, checks }) });
  }
  const checks = deployed.value;
  fx.log(`Deployed ${sha}`);
  await fx.status(app, sha, "kayra/deploy", "success", "Deployed");
  return typed<Outcome>({ ok: true, sha, urls, checks });
};
