import { appProjects, copyProject, type Color } from "./copies.ts";
import type { App } from "../app.ts";
import type { Bundle } from "./bundle.ts";
import { wireRoutes } from "./routes.ts";
import { typed } from "../../lib/typed.ts";

export type Argv = readonly [string, ...string[]];
export type Env = Readonly<Record<string, string>>;
export type Exit = { readonly code: number; readonly stdout: string };
export type ComposeApp = { readonly name: string };
export type ComposeBundle = { readonly compose: readonly { readonly path: string }[] };
export type ComposeRequest = {
  readonly app: ComposeApp;
  readonly appsDir: string;
  readonly bundle: ComposeBundle;
  readonly cwd: string;
  readonly env: Env;
};
export type ComposeRuntime = {
  readonly config: (request: ComposeRequest) => Promise<Exit>;
  readonly up: (request: ComposeRequest) => Promise<Exit>;
};
export type Execute = (argv: Argv, options: { readonly cwd: string; readonly env: Env; readonly stdin?: string; readonly capture?: boolean }) => Promise<Exit>;
export type Observe = (argv: Argv, options: { readonly cwd: string; readonly env: Env; readonly capture: boolean; readonly timeoutMs: number }) => Promise<Exit>;

/**
 * The run's directory: the app's compose files under app/, at their paths in
 * the app; the platform's files beside it, where no app file can stand in for
 * them.
 */
export const appFiles = "app";
export const imagesFile = "images.env";
export const routesFile = "routes.yml";

// Explicit -p prevents an inherited COMPOSE_PROJECT_NAME from choosing another project.
const project = (app: ComposeApp, appsDir: string, bundle: ComposeBundle) => {
  const dir = `${appsDir}/${app.name}`;
  return typed<readonly string[]>([
    "compose", "-p", app.name, "--project-directory", dir, "--env-file", `${dir}/.env`, "--env-file", imagesFile,
    ...bundle.compose.flatMap((file) => ["-f", `${appFiles}/${file.path}`] as const),
  ]);
};

// Do not resolve env_file before policy checks it; it could read another app's secrets.
export const config = (app: ComposeApp, appsDir: string, bundle: ComposeBundle) => typed<Argv>([
  "docker", ...project(app, appsDir, bundle), "config", "--no-env-resolution", "--format", "json",
]);

// Remove services dropped from this app's compose files.
export const up = (app: ComposeApp, appsDir: string, bundle: ComposeBundle) => typed<Argv>([
  "docker", ...project(app, appsDir, bundle), "-f", routesFile, "up", "-d", "--wait", "--wait-timeout", "180", "--remove-orphans",
]);

export const policy = (app: App, script: string, domain: string, bundle: Bundle) =>
  typed<Argv>(["bash", script, app.name, domain, JSON.stringify(wireRoutes(bundle.routes)), ...app.hosts]);

/** A blue/green app's copy, written beside the app's own files. */
export const copyFile = "copy.json";

/** The services both copies share, in the app's own project; nothing else there is touched. */
export const upShared = (app: ComposeApp, appsDir: string, bundle: ComposeBundle, services: readonly string[]) => typed<Argv>([
  "docker", ...project(app, appsDir, bundle), "-f", routesFile, "up", "-d", "--wait", "--wait-timeout", "180", ...services,
]);

/** Services of one copy. The file is already resolved but for environment keys without a value, which still come from the environment. */
export const upCopy = (app: ComposeApp, appsDir: string, color: Color, services: readonly string[]) => {
  const dir = `${appsDir}/${app.name}`;
  return typed<Argv>([
    "docker", "compose", "-p", copyProject(app.name, color), "--project-directory", dir, "--env-file", `${dir}/.env`, "--env-file", imagesFile, "-f", copyFile,
    "up", "-d", "--wait", "--wait-timeout", "180", ...services,
  ]);
};

/** A copy gone, with the nameless volumes its images asked for: the policy lets it have no other. */
export const downCopy = (app: ComposeApp, color: Color) => typed<Argv>(["docker", "compose", "-p", copyProject(app.name, color), "down", "--remove-orphans", "--volumes"]);

export const copyLogs = (app: ComposeApp, color: Color) => typed<Argv>(["docker", "compose", "-p", copyProject(app.name, color), "logs", "--no-color", "--tail", "50"]);

export const appLogs = (app: ComposeApp) => typed<Argv>(["docker", "compose", "-p", app.name, "logs", "--no-color", "--tail", "50"]);

/**
 * What a Compose killed while it replaced a container leaves: the next one,
 * created under a temporary name and never started, beside the one it was to
 * replace. The next `up` would remove the one that runs, keep the other, not
 * start it, and fail. A never-started container on its own is fine: `up`
 * starts it.
 */
export const halfMade = (stdout: string) => {
  const containers = stdout.split("\n").flatMap((line) => {
    const [id = "", service = "", state = ""] = line.split("|");
    return Object.freeze(id === "" ? [] : [{ id, service, state } as const]);
  });
  return Object.freeze(containers
    .filter(({ service, state }) => state === "created" && containers.some((other) => other.service === service && other.state !== "created"))
    .map(({ id }) => id));
};

/** Removes those of the app's own project, before an `up` of it. */
export const clearHalfMade = async (app: ComposeApp, exec: Execute) => {
  const here = { cwd: "/", env: {} } as const;
  const listed = await exec(
    ["docker", "ps", "-a", "--no-trunc", "--filter", `label=com.docker.compose.project=${app.name}`, "--format", '{{.ID}}|{{.Label "com.docker.compose.service"}}|{{.State}}'],
    { ...here, capture: true },
  );
  const left = listed.code === 0 ? halfMade(listed.stdout) : [];
  if (left.length > 0) await exec(["docker", "rm", ...left], here);
};

export const composeRuntime = (exec: Execute) => typed<ComposeRuntime>({
  config: ({ app, appsDir, bundle, cwd, env }) => exec(config(app, appsDir, bundle), { cwd, env, capture: true }),
  up: async ({ app, appsDir, bundle, cwd, env }) => {
    await clearHalfMade(app, exec);
    return exec(up(app, appsDir, bundle), { cwd, env });
  },
});

/**
 * A point-in-time Docker query: running or restarting containers of the
 * project, or a blue/green copy in any state. Docker starts a copy again
 * itself after a reboot; one that stays stopped was stopped for a release
 * whose migration its code may not live with, and nobody starts it unasked.
 */
export type ComposeProjectObservation = "present" | "absent" | "unavailable";

export const observeComposeProject = async (app: ComposeApp, observe: Observe) => {
  // Filters on one label name are joined with and, so each project is asked for on its own.
  const exits = await Promise.all(appProjects(app.name).map((name) => observe(
    ["docker", "ps", "-q", "--filter", `label=com.docker.compose.project=${name}`, ...(name === app.name ? ["--filter", "status=running", "--filter", "status=restarting"] : ["-a"])],
    { cwd: "/", env: {}, capture: true, timeoutMs: 30_000 },
  )));
  return typed<ComposeProjectObservation>(exits.some((exit) => exit.code !== 0) ? "unavailable" : exits.every((exit) => exit.stdout.trim() === "") ? "absent" : "present");
};

/** Unknown counts as running: a restore must not deploy over an app Docker could not be asked about. */
export const composeProjectRunning = async (app: ComposeApp, observe: Observe) =>
  (await observeComposeProject(app, observe)) !== "absent";
