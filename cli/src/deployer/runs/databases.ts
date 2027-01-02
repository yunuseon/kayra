import type { App, Database } from "../app.ts";
import { appProjects } from "../build/copies.ts";
import { err, ok, type Result } from "../../lib/result.ts";
import type { Sha } from "../brand.ts";
import type { Exit, Outcome } from "./run.ts";
import { roomNeeded } from "./run.ts";
import { typed } from "../../lib/typed.ts";

/** A container of an app that is running now. */
export type Running = { readonly id: string; readonly project: string; readonly service: string };

/** What backing up and restoring apps' databases does to the server. */
export type DatabaseEffects = {
  readonly log: (line: string) => void;
  readonly running: (app: App) => Promise<Result<readonly Running[], string>>;
  /** scripts/platform/database.sh. */
  readonly database: (action: "dump" | "load" | "swap", container: string, database: string, file: string) => Promise<Exit>;
  readonly exists: (path: string) => boolean;
  readonly diskFree: () => number;
  readonly stop: (containers: readonly string[]) => Promise<Exit>;
  /** The files fetched for a restore, gone. */
  readonly clear: (app: App) => void;
  readonly lastRelease: (app: App) => Sha | undefined;
  readonly replacing: () => Promise<void>;
  readonly deploy: (app: App, commit: Sha) => Promise<Outcome>;
};

/** backups/databases/ holds each database's newest dump, which the server's backup takes along; backups/restore/ what it brought back. */
export const dumpFile = (platformDir: string, kind: "databases" | "restore", app: App, { service, name }: Database) =>
  `${platformDir}/backups/${kind}/${app.name}/${service}/${name}.dump`;

type Located = { readonly database: Database; readonly container: string | undefined };

/** The container of each of the app's databases: in the app's own project, which both copies of a blue/green app share. */
const databaseContainers = (app: App, running: readonly Running[]) =>
  Object.freeze(app.databases.map((database) => typed<Located>({
    database,
    container: running.find((each) => each.project === app.name && each.service === database.service)?.id,
  })));

const failed = (error: string) => typed<Outcome>({ ok: false, error });

const none = typed<readonly string[]>([]);

/** One after the other, going on past a failure: one app's broken database costs no other app its backup. */
const inTurn = <T, R>(items: readonly T[], act: (item: T) => Promise<R>) =>
  items.reduce<Promise<readonly R[]>>(async (before, item) => Object.freeze([...await before, await act(item)]), Promise.resolve([]));

/** The databases job: every database the server's deployed apps declare, each into its file. */
export const backUpDatabases = async (apps: readonly App[], platformDir: string, fx: DatabaseEffects) => {
  const problems = await inTurn(apps, async (app) => {
    if (app.databases.length === 0) return none;
    if (fx.lastRelease(app) === undefined) {
      fx.log(`${app.name}: not deployed yet, so nothing to back up`);
      return none;
    }
    const running = await fx.running(app);
    if (!running.ok) return Object.freeze([`${app.name}: ${running.error}`]);
    const undumped = await inTurn(databaseContainers(app, running.value), async ({ database, container }) => {
      const label = `${app.name}'s ${database.name}`;
      if (container === undefined) return Object.freeze([`${label}: service ${database.service} is not running`]);
      if (fx.diskFree() < roomNeeded) return Object.freeze([`${label}: less than 1 GiB free`]);
      const exit = await fx.database("dump", container, database.name, dumpFile(platformDir, "databases", app, database));
      return exit.code === 0 ? none : Object.freeze([`${label}: not dumped`]);
    });
    return Object.freeze(undumped.flat());
  });
  const all = problems.flat();
  all.forEach((problem) => { fx.log(`✗ ${problem}`); });
  return typed<Outcome>(all.length === 0 ? { ok: true } : failed(all.join("; ")));
};

/**
 * An app's databases as the files in backups/restore/ hold them. Loaded beside
 * the ones in use first, while the app serves: a file that does not load
 * changes nothing. Then the app stops, all but its databases, each loaded one
 * takes its database's name, and the last good release is deployed again,
 * whose migrations bring an older backup up to date.
 */
const putBack = async (app: App, platformDir: string, fx: DatabaseEffects) => {
  const live = fx.lastRelease(app);
  if (app.databases.length === 0) return failed(`${app.name} declares no databases in its app.yml`);
  if (live === undefined) return failed(`${app.name} has not been deployed here: deploy it first, which creates its databases`);
  const absent = app.databases.filter((database) => !fx.exists(dumpFile(platformDir, "restore", app, database)));
  if (absent.length > 0) return failed(`the backup holds no ${absent.map(({ service, name }) => `${service}/${name}`).join(", ")}; nothing was changed`);
  // Each is there twice from now on, and a deploy on a full disk would be refused once the app had stopped.
  if (fx.diskFree() < roomNeeded) return failed("less than 1 GiB free; nothing was changed");
  const running = await fx.running(app);
  if (!running.ok) return failed(running.error);
  const located = databaseContainers(app, running.value);
  const ready = located.flatMap(({ database, container }) => (container === undefined ? Object.freeze([]) : Object.freeze([{ database, container } as const])));
  if (ready.length < located.length) return failed(`${located.filter(({ container }) => container === undefined).map(({ database }) => database.service).join(", ")} is not running; nothing was changed`);

  const each = (action: "load" | "swap") => inTurn(ready, async ({ database, container }) =>
    (await fx.database(action, container, database.name, dumpFile(platformDir, "restore", app, database))).code === 0);
  if ((await each("load")).includes(false)) return failed("the backup did not load; nothing was changed");

  const databases = new Set(ready.map(({ container }) => container));
  const others = running.value.filter(({ id }) => !databases.has(id)).map(({ id }) => id);
  await fx.replacing();
  const stopped = others.length === 0 ? ok(undefined) : (await fx.stop(others)).code === 0 ? ok(undefined) : err("the app did not stop");
  const swapped = stopped.ok && !(await each("swap")).includes(false);
  // Whatever became of the databases, the app was stopped: it starts again either way.
  const started = await fx.deploy(app, live);
  if (!swapped) return typed<Outcome>({ ...started, ok: false, error: `${stopped.ok ? "a database was not replaced" : stopped.error}; see the log${started.ok ? "; the app runs again" : ""}` });
  return started.ok ? started : typed<Outcome>({ ...started, error: `the databases are restored, but the app did not start again: ${started.error ?? "see the log"}` });
};

/** The fetched files go whatever came of them: they are the app's data. */
export const restoreDatabases = async (app: App, platformDir: string, fx: DatabaseEffects) => {
  const outcome = await putBack(app, platformDir, fx);
  fx.clear(app);
  return outcome;
};

/** `docker ps`, as `running` reads it. */
export const runningFormat = '{{.ID}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}';

export const parseRunning = (app: App, stdout: string) =>
  Object.freeze(stdout.split("\n").flatMap((line) => {
    const [id = "", project = "", service = ""] = line.split("|");
    return appProjects(app.name).includes(project) ? Object.freeze([typed<Running>({ id, project, service })]) : Object.freeze([]);
  }));
