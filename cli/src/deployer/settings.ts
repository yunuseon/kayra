import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "../lib/result.ts";
import { parseCron, type Cron } from "./cron.ts";
import { parseNotify, type Notifier } from "./forges/notify.ts";
import { notifierFor } from "./forges/notifier.ts";
import type { Env } from "./runs/run.ts";
import { typed } from "../lib/typed.ts";

/** What the deployer runs with, from its environment and the secrets mounted into it. */
export type Settings = {
  readonly platformDir: string;
  readonly appsDir: string;
  readonly builder: string;
  readonly domain: string;
  readonly policyScript: string;
  readonly blueGreenPolicyScript: string;
  readonly gcScript: string;
  readonly renovateImage: string;
  readonly renovate: Cron | undefined;
  /** When the apps' databases are dumped for the server's backup; undefined where its vars.yml does not ask for it. */
  readonly databases: Cron | undefined;
  readonly databaseScript: string;
  readonly gc: Cron;
  /** In the working day: its alerts ask for something to be done. */
  readonly expiry: Cron;
  readonly poll: Cron;
  readonly env: Env;
  /** The server's name in the fleet, for alerts that may come from several. */
  readonly server: string;
  readonly notifier: Notifier;
};

/** Mounted into the deployer only: the platform's tokens, each app's secrets, the notifier's key. */
export const mounts = { platform: "/run/platform-secrets", apps: "/run/app-secrets", deployer: "/run/deployer-secrets" } as const;

/** A platform token, read on every use: a new one needs no restart. */
export const token = (name: string) => {
  const path = join(mounts.platform, name);
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
};

const must = <T>(result: Result<T, string>) => {
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

export const settings = (env: NodeJS.ProcessEnv) => {
  const scripts = env["PLATFORM_SCRIPTS"] ?? "/opt/kayra/scripts/platform";
  const platformDir = env["PLATFORM_DIR"] ?? "/opt/platform";
  const strings = Object.fromEntries(Object.entries(env).flatMap(([key, value]) => typed<readonly (readonly [string, string])[]>(value === undefined ? [] : [[key, value]])));
  return typed<Settings>({
    platformDir,
    appsDir: env["APPS_DIR"] ?? "/opt/apps",
    builder: env["BUILDER_URL"] ?? "http://builder:8081",
    domain: env["DOMAIN"] ?? "localhost",
    policyScript: join(scripts, "compose-policy.sh"),
    blueGreenPolicyScript: join(scripts, "blue-green-policy.sh"),
    gcScript: join(scripts, "registry-gc.sh"),
    renovateImage: env["RENOVATE_IMAGE"] ?? "",
    renovate: env["PLATFORM_RENOVATE"] === "true" ? must(parseCron(env["RENOVATE_SCHEDULE"] ?? "0 4 * * 1")) : undefined,
    databases: (env["APP_DATABASES_BACKUP"] ?? "") === "" ? undefined : must(parseCron(env["APP_DATABASES_BACKUP"] ?? "")),
    databaseScript: join(scripts, "database.sh"),
    gc: must(parseCron("0 3 * * *")),
    expiry: must(parseCron("0 8 * * *")),
    poll: must(parseCron(env["DEPLOY_POLL"] ?? "17 * * * *")),
    env: strings,
    server: env["SERVER"] ?? env["DOMAIN"] ?? "this server",
    notifier: notifierFor(must(parseNotify(env["NOTIFIER"])), platformDir, mounts.deployer),
  });
};

/** Where runs/ is: <owner>/<id>/{meta.json,log}. */
export const runsDir = (s: Settings) => join(s.platformDir, "runs");

/** Where Traefik reads an app's copies from: one file per app, `_` keeping it apart from the platform's own. */
export const copyRoutesPath = (s: Settings, app: string) => join(s.platformDir, "traefik", "dynamic", `app_${app}.yml`);
