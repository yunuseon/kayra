import { err, flatMap, ok, type Result } from "../../lib/result.ts";
import type { ComposeRequest } from "../build/compose.ts";
import type { App } from "../app.ts";
import type { Bundle } from "../build/bundle.ts";
import { copyFile, copyMemory, copyRoutes, leftOver, other, placements, serviceInCopy, serving, withCandidate, type AppContainer, type BlueGreen, type Color } from "../build/blue-green.ts";
import { readinessUrl, routesOverride, type Route } from "../build/routes.ts";
import type { Exit, Site } from "./run.ts";

/** What the server runs of an app, which copy its visitors reach, and the file that says so to Traefik. */
export type Observed = { readonly live: Color | undefined; readonly routes: string | undefined; readonly containers: readonly AppContainer[] };

/** What a URL answered through Traefik: 0 if nothing did, and the copy it came from. */
export type Answer = { readonly status: number; readonly copy: string };

/** What a blue/green run does to the world, beside what every run does. */
export type CopyEffects = {
  readonly observe: (app: App) => Promise<Result<Observed, string>>;
  readonly policy: (app: App, script: string, spec: BlueGreen, routes: readonly Route[], resolved: string) => Promise<Exit>;
  /** What the server could still give out, in bytes. */
  readonly memory: () => number;
  /** What a request must show to reach the copy that is not live yet. */
  readonly token: () => string;
  readonly writeCopy: (cwd: string, content: string) => Promise<void>;
  readonly startShared: (request: ComposeRequest, services: readonly string[]) => Promise<Exit>;
  readonly startCopy: (request: ComposeRequest, color: Color, services: readonly string[]) => Promise<Exit>;
  readonly logs: (app: App, color: Color) => Promise<Exit>;
  readonly removeCopy: (app: App, color: Color) => Promise<Exit>;
  readonly stop: (containers: readonly string[]) => Promise<Exit>;
  readonly discard: (containers: readonly string[]) => Promise<Exit>;
  /** The app's file in Traefik's directory, replaced in one step; undefined removes it. */
  readonly route: (app: App, content: string | undefined) => Promise<void>;
  readonly ask: (url: string, token: string | undefined) => Promise<Answer>;
};

type World = {
  readonly log: (line: string) => void;
  readonly pause: (ms: number) => Promise<void>;
  readonly writeRoutes: (cwd: string, content: string) => Promise<void>;
  readonly replacing: () => Promise<void>;
  readonly copies: CopyEffects;
};

/** How long a request the old copy is still answering may take once visitors reach the new one. */
const drain = 30_000;

const tries = 60;
const apart = 1_000;

const step = async (fx: World, label: string, effect: () => Promise<Exit>) => {
  fx.log(`── ${label}`);
  const exit = await effect();
  return exit.code === 0 ? ok<undefined>(undefined) : err(`${label} failed (exit ${String(exit.code)})`);
};

const nothing = Promise.resolve(ok<undefined>(undefined));

const mib = (bytes: number) => `${String(Math.ceil(bytes / 1_048_576))} MiB`;

/** What is left of an interrupted run, or of a copy whose time is over: everything but the live copy and what it shares. */
export const tidy = async (app: App, observed: Observed, fx: Pick<World, "log" | "copies">) => {
  const left = leftOver(observed.live, observed.containers);
  if (left.copies.length > 0 || left.containers.length > 0) fx.log(`── Removing ${[...left.copies.map((color) => `the ${color} copy`), ...(left.containers.length > 0 ? ["the containers from before"] : [])].join(" and ")}`);
  const removed = await Promise.all([
    ...left.copies.map((color) => fx.copies.removeCopy(app, color)),
    ...(left.containers.length > 0 ? [fx.copies.discard(left.containers)] : []),
  ]);
  return removed.every((exit) => exit.code === 0) ? ok<undefined>(undefined) : err("what is left of an earlier copy could not be removed");
};

/** An app that deploys in place again: its copies go first, as its containers would. */
export const leaveCopies = async (app: App, fx: World) => {
  const observed = await fx.copies.observe(app);
  if (!observed.ok) return observed;
  const { live, containers } = observed.value;
  if (live === undefined && containers.every((container) => container.copy === undefined)) return ok<undefined>(undefined);
  fx.log("── No blue_green at this commit: the app is replaced in place");
  await fx.copies.route(app, undefined);
  return tidy(app, { live: undefined, routes: undefined, containers }, fx);
};

/** Ready: 2xx or 3xx where the route has a check, else anything below 500, and from the copy asked for. */
const answers = ({ status, copy }: Answer, strict: boolean, color: Color) =>
  copy === color && (strict ? status >= 200 && status < 400 : status > 0 && status < 500);

const askUntil = async (fx: World, url: string, good: (answer: Answer) => boolean, token: string | undefined, attempt = 1): Promise<string | undefined> => {
  const answer = await fx.copies.ask(url, token);
  if (good(answer)) return undefined;
  if (attempt >= tries) return `${url} ${answer.status === 0 ? "did not answer" : `answered ${String(answer.status)}${answer.copy === "" ? "" : ` from the ${answer.copy} copy`}`}`;
  await fx.pause(apart);
  return askUntil(fx, url, good, token, attempt + 1);
};

const everyUrl = async (fx: World, routes: readonly Route[], domain: string, good: (answer: Answer, strict: boolean) => boolean, token?: string) => {
  const urls = [...new Set(routes.map((route) => readinessUrl(route, domain)))];
  const strict = (url: string) => routes.some((route) => route.check !== undefined && readinessUrl(route, domain) === url);
  const bad = (await Promise.all(urls.map((url) => askUntil(fx, url, (answer) => good(answer, strict(url)), token)))).filter((why) => why !== undefined);
  return bad.length === 0 ? ok<undefined>(undefined) : err(bad.join("; "));
};

const fits = (spec: BlueGreen, resolved: string, fx: World) =>
  flatMap(copyMemory(spec, resolved), (needed) => {
    const available = fx.copies.memory();
    return !spec.overlap || needed <= available
      ? ok<undefined>(undefined)
      : err(`not enough memory for two copies: the new one may take ${mib(needed)}, ${mib(available)} is available (blue_green.overlap: false stops the live copy first)`);
  });

/**
 * The next copy beside the live one, tried through Traefik with a token only
 * this run knows, then the switch. Whatever fails before the switch leaves the
 * live copy answering. With `overlap: false` the live copy stops first, and
 * stays stopped if the release fails: its code may not live with what the
 * release has already done to the data.
 */
export const deployCopies = async (
  app: App, spec: BlueGreen, bundle: Bundle, resolved: string, request: ComposeRequest, site: Site, fx: World, record: () => Promise<void>,
) => {
  const allowed = await step(fx, "Admission: blue/green", () => fx.copies.policy(app, site.blueGreenPolicyScript, spec, bundle.routes, resolved));
  if (!allowed.ok) return err("refused: two copies of this app cannot run side by side as app.yml has it");
  const placed = placements(spec, resolved);
  if (!placed.ok) return placed;
  const { copied, stable, single } = placed.value;

  const observed = await fx.copies.observe(app);
  if (!observed.ok) return observed;
  const { live, containers, routes: previous } = observed.value;
  const color = other(live);
  const stale = await tidy(app, observed.value, fx);
  if (!stale.ok) return stale;
  const room = fits(spec, resolved, fx);
  if (!room.ok) return room;

  const shared = routesOverride(app.name, site.domain, [], resolved);
  const copy = copyFile(app.name, color, spec, bundle.routes, resolved);
  if (!shared.ok) return shared;
  if (!copy.ok) return copy;
  await fx.writeRoutes(request.cwd, shared.value);
  await fx.copies.writeCopy(request.cwd, copy.value);

  const sharing = stable.length === 0 ? await nothing : await step(fx, `Up: ${stable.join(", ")}, shared by both copies`, () => fx.copies.startShared(request, stable));
  if (!sharing.ok) return sharing;

  const old = serving(live, containers, stable);
  const running = old.filter((container) => container.state === "running").map((container) => container.id);
  const stopsLive = !spec.overlap && running.length > 0;
  if (stopsLive) await fx.replacing();
  const stopped = !stopsLive ? await nothing : await step(fx, "Stopping the live copy first (overlap: false)", () => fx.copies.stop(running));
  if (!stopped.ok) return stopped;

  /** The candidate gone, and Traefik's file as it was; `switching` gives Traefik the time to read it first. */
  const giveUp = async (why: string, switching = false) => {
    await fx.copies.logs(app, color);
    await fx.copies.route(app, previous);
    if (switching) await fx.pause(5 * apart);
    await fx.copies.removeCopy(app, color);
    return err(old.length === 0 ? why
      : spec.overlap && running.length > 0 ? `${why}; the live copy still answers`
      : `${why}; the app is down: the release before it was stopped for an overlap: false, and is not started again by itself. Deploy a fixed commit, or the old one if its code can live with the data as it is now (kayra app deploy)`);
  };

  const started = await step(fx, `Up: the ${color} copy`, () => fx.copies.startCopy(request, color, copied.map((service) => serviceInCopy(service, color))));
  if (!started.ok) return giveUp(started.error);

  fx.log(`── Ready? The ${color} copy, before visitors reach it`);
  const token = fx.copies.token();
  await fx.copies.route(app, withCandidate(previous, copyRoutes(app.name, site.domain, bundle.routes, color, token)));
  const ready = await everyUrl(fx, bundle.routes, site.domain, (answer, strict) => answers(answer, strict, color), token);
  if (!ready.ok) return giveUp(`not ready: ${ready.error}`);

  fx.log(`── Switching to the ${color} copy`);
  await fx.copies.route(app, copyRoutes(app.name, site.domain, bundle.routes, color));
  const switched = await everyUrl(fx, bundle.routes, site.domain, (answer) => answer.copy === color);
  if (!switched.ok) return giveUp(`Traefik did not follow: ${switched.error}`, true);
  await record();

  if (spec.overlap && running.length > 0) {
    fx.log(`── The copy before it finishes its requests (${String(drain / 1000)} s)`);
    await fx.pause(drain);
  }
  const now = await fx.copies.observe(app);
  if (!now.ok) return now;
  const cleared = await tidy(app, now.value, fx);
  if (!cleared.ok) return cleared;
  return single.length === 0 ? nothing : step(fx, `Up: ${single.join(", ")}, now that no other copy runs`, () => fx.copies.startCopy(request, color, single.map((service) => serviceInCopy(service, color))));
};
