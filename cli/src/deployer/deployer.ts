import { randomBytes } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { field, registered, registrations, type App } from "./app.ts";
import { appName, appOwner, isJobName, newRunId, type Owner } from "./brand.ts";
import { builderResolve } from "./build/client.ts";
import { json, send } from "../lib/http.ts";
import { describe, empty, enqueue, finish, jobRequest, type Queue, type Request, type Why } from "./runs/queue.ts";
import { moved, type RunMeta } from "./runs/records.ts";
import { deliver } from "./forges/notify.ts";
import { schedule } from "./schedule.ts";
import { runMaintenance, type MaintenanceEffects } from "./runs/maintenance.ts";
import { tidy } from "./runs/blue-green.ts";
import { backUpDatabases, restoreDatabases, type DatabaseEffects } from "./runs/databases.ts";
import { checkExpiry, gatherExpiry } from "./runs/expiry.ts";
import { commandExecution, copyEffects, databaseEffects, effects, expiryWorld, runPage, siteOf } from "./runs/effects.ts";
import { deploy, type Effects, type Outcome } from "./runs/run.ts";
import { resume, toRestore, type Deployed } from "./runs/restore.ts";
import { spawnLines } from "./process.ts";
import { abandonInterruptedRuns, appendLog, meta, prune, releasesOf, runsOf, writeMeta } from "./runs/store.ts";
import { runsDir, settings, token, type Settings } from "./settings.ts";
import { typed } from "../lib/typed.ts";
import { assess, gather } from "./health.ts";
import { acquireComposeAppLease } from "./runs/lease.ts";
import { composeProjectRunning } from "./build/compose.ts";

/**
 * The deployer: the half that holds the docker socket and the app secrets.
 * Never routed by Traefik. It queues runs, asks the builder for bundles,
 * admits and starts them, records releases, posts commit statuses, and runs
 * the platform's scheduled jobs (registry GC, Renovate, the dump of the apps'
 * databases, the look at what runs out, the hourly poll).
 *
 *   :8090  platform-internal: POST /push/<app> (the builder, after a webhook),
 *          GET /health (the builder, for deploy.<domain>/health)
 *   :8091  inside the container only: POST /deploy, POST /restore, POST /job (kayra app …, kayra job …)
 */

const keepRuns = 50;

const registeredApps = (s: Settings) => registrations(s.platformDir).apps;

const work = async (s: Settings, request: Request, fx: Effects, data: DatabaseEffects, exec: MaintenanceEffects["exec"]) => {
  if (request.work.kind === "job") {
    if (request.work.job === "expiry") {
      const items = await gatherExpiry(registeredApps(s), s, expiryWorld);
      return checkExpiry(items, { server: s.server, notifier: s.notifier, now: Date.now(), log: fx.log }, request.work.dryRun);
    }
    return request.work.job === "databases"
      ? request.work.dryRun ? { ok: false, error: "the databases job has no dry run" } : backUpDatabases(registeredApps(s), s.platformDir, data)
      : typed<Outcome>(await runMaintenance({ job: request.work.job, dryRun: request.work.dryRun }, s, { token, exec }));
  }
  const app = registered(s.platformDir, request.work.app);
  if (!app.ok) {
    fx.log(app.error);
    return typed<Outcome>({ ok: false });
  }
  return request.work.kind === "restore" ? restoreDatabases(app.value, s.platformDir, data) : deploy(app.value, request.work.ref, siteOf(s), fx);
};

/** The daemon's one mutable cell: the queue, swapped whole on every change. */
// eslint-disable-next-line functional/prefer-immutable-types -- the daemon's state lives here, nowhere else
const cell: { queue: Queue } = { queue: empty(2) };

// The lease covers queued and running requests for an app, including run records.
const leases = new Map<Owner, NonNullable<ReturnType<typeof acquireComposeAppLease>>>();

const releaseIdleLease = (owner: Owner) => {
  if (cell.queue.running.some((request) => request.owner === owner) || cell.queue.waiting.some((request) => request.owner === owner)) return;
  leases.get(owner)?.close();
  // eslint-disable-next-line functional/immutable-data -- an idle app no longer holds its host lease
  leases.delete(owner);
};

type Change = { readonly queue: Queue; readonly start: readonly Request[]; readonly replaced?: readonly Request[] };

const asked = (request: Request, state: RunMeta["state"]) =>
  typed<RunMeta>({ id: request.id, owner: request.owner, ...describe(request), state, started: new Date().toISOString() });

/** Applies a change to the queue, starts what it lets start, and ends what it replaced; returns what started. */
const swap = (s: Settings, change: (queue: Queue) => Change) => {
  const next = change(cell.queue);
  // eslint-disable-next-line functional/immutable-data -- the daemon's state lives here, nowhere else
  cell.queue = next.queue;
  (next.replaced ?? []).forEach((request) => {
    const was = meta(runsDir(s), request.owner, request.id);
    writeMeta(runsDir(s), request.owner, { ...(was ?? asked(request, "superseded")), state: "superseded", finished: new Date().toISOString() });
  });
  next.start.forEach((request) => {
    void start(s, request);
  });
  return next.start;
};

/** A request on record as queued before the queue sees it, so whoever asked can follow it by its id at once. */
const ask = (s: Settings, request: Request) => {
  if (request.work.kind !== "job" && !leases.has(request.owner)) {
    const app = request.work.app;
    try {
      const lease = acquireComposeAppLease(join(s.platformDir, "removal-locks"), app);
      if (lease === undefined) return "busy" as const;
      // eslint-disable-next-line functional/immutable-data -- the queue owns one lease for each admitted app
      leases.set(request.owner, lease);
      if (lstatSync(join(s.platformDir, "removing", app + ".json"), { throwIfNoEntry: false }) !== undefined || !registered(s.platformDir, app).ok) {
        releaseIdleLease(request.owner);
        return "busy" as const;
      }
    } catch {
      releaseIdleLease(request.owner);
      return "unavailable" as const;
    }
  }
  try {
    writeMeta(runsDir(s), request.owner, asked(request, "queued"));
    const started = swap(s, (queue) => enqueue(queue, request)).includes(request);
    return started ? "running" as const : "queued" as const;
  } catch (error) {
    releaseIdleLease(request.owner);
    throw error;
  }
};

/** Bookkeeping that may fail without taking the daemon, and with it every other app's runs, down. */
const keeping = (write: () => void) => {
  try {
    write();
  } catch (error) {
    console.error(String(error));
  }
};

const newId = () => newRunId(new Date(), randomBytes(3).toString("hex"));

const start = async (s: Settings, request: Request) => {
  const id = request.id;
  const runs = runsDir(s);
  const begun = asked(request, "running");
  writeMeta(runs, request.owner, begun);
  const log = (line: string) => {
    appendLog(runs, request.owner, id, line);
  };
  const scratch = mkdtempSync(join(tmpdir(), `${id}-`));
  const lease = leases.get(request.owner);
  const fx = effects(s, request.owner, id, scratch, log, lease?.fd);
  const outcome = await work(s, request, fx, databaseEffects(s, fx, log, lease?.fd), commandExecution(log)).catch((error: unknown) => {
    log(`deployer: ${String(error)}`);
    return typed<Outcome>({ ok: false, error: "the deployer failed; see the log" });
  });
  // A full disk may refuse even this: the run then ends on record when the deployer next starts.
  keeping(() => { writeMeta(runs, request.owner, {
    ...(meta(runs, request.owner, id) ?? begun),
    ...(outcome.sha === undefined ? {} : { sha: outcome.sha }),
    state: outcome.ok ? "success" : "failure",
    finished: new Date().toISOString(),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    ...(outcome.urls === undefined ? {} : { urls: outcome.urls }),
    ...(outcome.checks === undefined ? {} : { checks: outcome.checks }),
  }); });
  await deliver(
    s.notifier,
    { server: s.server, request, ok: outcome.ok, ...(outcome.sha === undefined ? {} : { sha: outcome.sha }), ...(outcome.error === undefined ? {} : { error: outcome.error }), page: runPage(s, request.owner, id) },
    log,
  );
  prune(runs, request.owner, keepRuns);
  rmSync(scratch, { recursive: true, force: true });
  swap(s, (queue) => finish(queue, request.owner));
  releaseIdleLease(request.owner);
};

const deployRequest = (app: App, ref: string, why: Why) => typed<Request>({
  id: newId(),
  owner: appOwner(app.name),
  work: { kind: "deploy", app: app.name, ref, why },
});

/** The webhook's fallback: an app whose ref moved to a commit no run has tried yet and no release runs (runs are pruned, releases are not). */
const poll = async (s: Settings) => {
  await Promise.all(
    registeredApps(s).map(async (app) => {
      const commit = await builderResolve(s.builder, app, app.ref);
      const tried = runsOf(runsDir(s), appOwner(app.name)).flatMap((run) => Object.freeze(run.sha === undefined ? [] : [run.sha]));
      const lastRelease = releasesOf(s.platformDir, app.name)[0];
      if (commit.ok && moved(commit.value, tried, lastRelease?.sha)) ask(s, deployRequest(app, app.ref, "poll"));
    }),
  );
};

/** An app's deploy took the deployer down twice: it is not tried a third time, and somebody has to hear of it. */
const giveUp = async (s: Settings, app: App) => {
  const request = deployRequest(app, app.ref, "restore");
  const interrupted = runsOf(runsDir(s), request.owner)[0]?.id ?? request.id;
  const error = "the deployer restarted in the middle of it twice, so it is not tried again by itself";
  console.log(`${app.name}: ${error}`);
  await deliver(s.notifier, { server: s.server, request, ok: false, error, page: runPage(s, request.owner, interrupted) }, console.log);
};

/**
 * After the deployer starts (and Docker with it): a deploy it went away from
 * is asked for again, and each other app that was deployed and runs no
 * container now is deployed again at the release that ran. A Docker
 * update or a reboot stops every container; an app deployed before the
 * platform gave every service a restart policy would otherwise stay down.
 */
const restore = async (s: Settings) => {
  const registrationsNow = registeredApps(s);
  const cut = registrationsNow.map((app) => ({ app, next: resume(runsOf(runsDir(s), appOwner(app.name))) } as const));
  cut.forEach(({ app, next }) => {
    if (next.kind === "again") ask(s, deployRequest(app, next.ref, "restore"));
    const live = releasesOf(s.platformDir, app.name)[0]?.sha;
    if (next.kind === "live" && live !== undefined) ask(s, deployRequest(app, live, "restore"));
    if (next.kind === "giveUp") void giveUp(s, app);
  });
  const apps = registrationsNow.filter((app) => !cut.some((each) => each.app === app && (each.next.kind === "again" || each.next.kind === "live")));
  const states = await Promise.all(apps.map(async (app) => [app.name, await composeProjectRunning(app, (argv, options) => spawnLines(argv, options, () => undefined))] as const));
  const up = new Map(states);
  toRestore(
    apps.map((app) => {
      return typed<Deployed>({ app: app.name, live: releasesOf(s.platformDir, app.name)[0]?.sha });
    }),
    (app) => up.get(app) ?? true,
  ).forEach(({ app, live }) => {
    const registration = apps.find((each) => each.name === app);
    if (registration !== undefined) ask(s, deployRequest(registration, live, "restore"));
  });
};

/**
 * What an interrupted blue/green run left, removed before any run starts: the
 * file Traefik reads says which copy is live, so a candidate that had not
 * taken over goes, and so does a copy whose successor had. An app somebody is
 * removing right now is left to them.
 */
const clearCopies = async (s: Settings) => {
  await Promise.all(registeredApps(s).map(async (app) => {
    const lease = acquireComposeAppLease(join(s.platformDir, "removal-locks"), app.name);
    if (lease === undefined) return;
    try {
      const log = (line: string) => { console.log(`${app.name}: ${line}`); };
      const copies = copyEffects(s, log, lease.fd);
      const observed = await copies.observe(app);
      const cleared = observed.ok ? await tidy(app, observed.value, { log, copies }) : observed;
      if (!cleared.ok) log(cleared.error);
    } finally {
      lease.close();
    }
  }));
};

/** Long enough for Docker to have started the containers with a restart policy itself. */
const restoreAfter = 30_000;

const handle =
  (handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void) =>
  (request: IncomingMessage, response: ServerResponse) => {
    Promise.resolve(handler(request, response)).catch((error: unknown) => {
      console.error(error);
      if (!response.headersSent) send(response, 500, "internal error\n");
    });
  };

const accept = (s: Settings, response: ServerResponse, request: Request) => {
  const result = ask(s, request);
  if (result === "busy" || result === "unavailable") {
    send(response, result === "busy" ? 409 : 503, "the app is being registered, removed or purged; try again\n");
    return;
  }
  send(response, 202, `${JSON.stringify({ id: request.id, owner: request.owner, state: result })}\n`);
};

const health = async (s: Settings, response: ServerResponse, gatherFacts: typeof gather) => {
  const { apps, invalid } = registrations(s.platformDir);
  const released = apps.map(({ name }) => Object.freeze({ name, released: releasesOf(s.platformDir, name).length > 0 }));
  const assessed = assess({ ...await gatherFacts(released, runsDir(s)), invalidRegistrations: invalid });
  send(response, assessed.healthy ? 200 : 503, JSON.stringify(assessed), "application/json");
};

/** POST /push/<app>, from the builder once a webhook proved itself: a deploy of the app's own ref. */
const push = async (s: Settings, request: IncomingMessage, response: ServerResponse, gatherFacts: typeof gather) => {
  if (request.method === "GET" && new URL(request.url ?? "/", "http://deployer").pathname === "/health") {
    await health(s, response, gatherFacts);
    return;
  }
  const name = /^\/push\/([^/]+)$/.exec(new URL(request.url ?? "/", "http://deployer").pathname)?.[1];
  const app = name === undefined || !appName(name).ok ? undefined : registered(s.platformDir, name);
  if (request.method !== "POST" || app === undefined) {
    send(response, 404, "not found\n");
    return;
  }
  if (!app.ok) {
    send(response, 404, `${app.error}\n`);
    return;
  }
  accept(s, response, deployRequest(app.value, app.value.ref, "push"));
};

const pushHandler = (s: Settings, gatherFacts: typeof gather) => handle((request, response) => push(s, request, response, gatherFacts));

/** The pushes and health, with what health looks at given by a test. */
export const deployerPushHandler = (env: NodeJS.ProcessEnv, gatherFacts: typeof gather = gather) => pushHandler(settings(env), gatherFacts);

const control = async (s: Settings, request: IncomingMessage, response: ServerResponse) => {
  const path = new URL(request.url ?? "/", "http://deployer").pathname;
  const input = await json(request);
  if (request.method !== "POST" || typeof input !== "object" || input === null) {
    send(response, 400, "bad request\n");
    return;
  }
  if (path === "/deploy") {
    const name = field(input, "app");
    const ref = field(input, "ref");
    const why = field(input, "why") === "rollback" ? "rollback" : "deploy";
    const app = registered(s.platformDir, typeof name === "string" ? name : "");
    if (!app.ok) {
      send(response, 404, `${app.error}\n`);
      return;
    }
    accept(s, response, deployRequest(app.value, typeof ref === "string" && ref !== "" ? ref : app.value.ref, why));
    return;
  }
  if (path === "/restore") {
    const name = field(input, "app");
    const app = registered(s.platformDir, typeof name === "string" ? name : "");
    if (!app.ok) {
      send(response, 404, `${app.error}\n`);
      return;
    }
    accept(s, response, { id: newId(), owner: appOwner(app.value.name), work: { kind: "restore", app: app.value.name, why: "restore" } });
    return;
  }
  const job = field(input, "job");
  if (path === "/job" && isJobName(job)) {
    if (job === "databases" && s.databases === undefined) {
      send(response, 409, "this server backs up no app databases: restic_backup.app_databases in its vars.yml\n");
      return;
    }
    if (job === "renovate" && s.renovate === undefined) {
      send(response, 409, "this server has no renovate_repositories\n");
      return;
    }
    accept(s, response, jobRequest(newId(), job, field(input, "dryRun") === true, "manual"));
    return;
  }
  send(response, 404, "not found\n");
};

export const serveDeployer = async (env: NodeJS.ProcessEnv) => {
  const s = settings(env);
  keeping(() => { abandonInterruptedRuns(runsDir(s), () => new Date().toISOString()); });
  await clearCopies(s);
  createServer(pushHandler(s, gather)).listen(8090);
  createServer(handle((request, response) => control(s, request, response))).listen(8091, "127.0.0.1");
  schedule(s, {
    poll: () => { void poll(s); },
    gc: () => { ask(s, jobRequest(newId(), "gc", false, "schedule")); },
    expiry: () => { ask(s, jobRequest(newId(), "expiry", false, "schedule")); },
    databases: () => { ask(s, jobRequest(newId(), "databases", false, "schedule")); },
    renovate: () => { ask(s, jobRequest(newId(), "renovate", false, "schedule")); },
  });
  setTimeout(() => { void restore(s); }, restoreAfter);
  console.log(`deployer: :8090 pushes and health, 127.0.0.1:8091 control; renovate ${s.renovate === undefined ? "off" : "on"}`);
};
