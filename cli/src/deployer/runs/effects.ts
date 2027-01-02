import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { connect } from "node:tls";
import { all, err, ok } from "../../lib/result.ts";
import type { App } from "../app.ts";
import type { Owner, RunId } from "../brand.ts";
import { builderPrepare, builderResolve } from "../build/client.ts";
import { appFiles, appLogs, clearHalfMade, composeRuntime, copyFile, copyLogs, downCopy, imagesFile, policy, routesFile, upCopy, upShared, type Execute } from "../build/compose.ts";
import { candidateHeader, containerFormat, copyHeader, liveCopy, parseAppContainers } from "../build/blue-green.ts";
import { forge, type Answered, type Validity } from "../forges/forge.ts";
import type { ExpiryWorld } from "./expiry.ts";
import { forgeRepo } from "../../lib/forge-repo.ts";
import { spawnLines } from "../process.ts";
import { copyRoutesPath, mounts, runsDir, token, type Settings } from "../settings.ts";
import { releaseName } from "./records.ts";
import { meta, releasesOf, replaceFile, writeMeta } from "./store.ts";
import { parseRunning, runningFormat, type DatabaseEffects, type Running } from "./databases.ts";
import type { Answer, CopyEffects, Observed } from "./blue-green.ts";
import { deploy, type Effects, type Env } from "./run.ts";
import { typed } from "../../lib/typed.ts";

const appSecrets = (app: App) => {
  const read = all(
    app.secrets.map((key) => {
      const path = join(mounts.apps, app.name, key);
      return existsSync(path) ? ok<readonly [string, string]>([key, readFileSync(path, "utf8")]) : err(`${app.name}: secret ${key} is missing; run kayra apps`);
    }),
  );
  return read.ok ? ok<Env>(Object.fromEntries(read.value)) : read;
};

/**
 * A GET through Traefik on platform-internal, so it needs neither the public
 * DNS nor a way back in from outside. Its certificate is verify's to judge, not
 * readiness's: on multipass it is mkcert's, which this container does not trust.
 */
const ask = async (url: string, candidate?: string) => {
  const host = new URL(url).hostname;
  const shown = candidate === undefined ? [] : ["-H", `${candidateHeader}: ${candidate}`];
  const exit = await spawnLines(
    ["curl", "-sk", "-o", "/dev/null", "-m", "10", ...shown, "--connect-to", `${host}:443:traefik:443`, "-w", `%{http_code} %header{${copyHeader}}`, url],
    { cwd: "/", env: {}, capture: true, timeoutMs: 15_000 },
    () => undefined,
  );
  const [code = "", copy = ""] = exit.stdout.split(" ");
  const status = Number.parseInt(code, 10);
  return typed<Answer>({ status: Number.isNaN(status) ? 0 : status, copy });
};

const probe = async (url: string) => (await ask(url)).status;

/** A run's page, which its commit statuses link to. */
export const runPage = (s: Settings, who: Owner, id: RunId) => `https://deploy.${s.domain}/runs/${who}/${id}`;

export const commandExecution = (log: (line: string) => void, leaseFd?: number) => typed<Execute>((argv, options) => spawnLines(argv, { ...options, timeoutMs: 20 * 60_000, ...(leaseFd === undefined ? {} : { leaseFd }) }, log));

const availableMemory = () => Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) * 1024;

/** What a blue/green run does to this server; the deployer itself uses it to clear up as it starts. */
export const copyEffects = (s: Settings, log: (line: string) => void, leaseFd?: number) => {
  const exec = commandExecution(log, leaseFd);
  const here = { cwd: "/", env: {} } as const;
  return typed<CopyEffects>({
    observe: async (app) => {
      const listed = await exec(["docker", "ps", "-a", "--no-trunc", "--filter", "label=com.docker.compose.project", "--format", containerFormat], { ...here, capture: true });
      if (listed.code !== 0) return err("docker did not say what runs");
      const path = copyRoutesPath(s, app.name);
      const routes = existsSync(path) ? readFileSync(path, "utf8") : undefined;
      return ok<Observed>({ live: liveCopy(app.name, routes), routes, containers: parseAppContainers(app.name, listed.stdout) });
    },
    policy: (app, script, spec, routes, resolved) => {
      const checks = routes.map(({ service, check }) => Object.freeze({ service, check: check ?? null }));
      return exec(["bash", script, app.name, JSON.stringify(spec), JSON.stringify(checks)], { ...here, stdin: resolved });
    },
    memory: availableMemory,
    token: () => randomBytes(16).toString("hex"),
    writeCopy: (cwd, content) => {
      writeFileSync(join(cwd, copyFile), content, { mode: 0o600 });
      return Promise.resolve();
    },
    startShared: async ({ app, appsDir, bundle, cwd, env }, services) => {
      await clearHalfMade(app, exec);
      return exec(upShared(app, appsDir, bundle, services), { cwd, env });
    },
    startCopy: ({ app, appsDir, cwd, env }, color, services) => exec(upCopy(app, appsDir, color, services), { cwd, env }),
    logs: (app, color) => exec(copyLogs(app, color), here),
    removeCopy: (app, color) => exec(downCopy(app, color), here),
    stop: (containers) => exec(["docker", "stop", ...containers], here),
    discard: async (containers) => {
      const stopped = await exec(["docker", "stop", ...containers], here);
      return stopped.code === 0 ? exec(["docker", "rm", ...containers], here) : stopped;
    },
    route: (app, content) => {
      const path = copyRoutesPath(s, app.name);
      if (content === undefined) rmSync(path, { force: true });
      else {
        // Traefik reads no .tmp, and a rename never shows it half a file.
        replaceFile(path, content);
      }
      return Promise.resolve();
    },
    ask,
  });
};

/** What one run does to this server; its files go into `scratch`, which the run removes when it ends. */
export const effects = (s: Settings, who: Owner, id: RunId, scratch: string, log: (line: string) => void, leaseFd?: number) => typed<Effects>({
  log,
  resolve: (app, ref) => builderResolve(s.builder, app, ref),
  prepare: (app, commit) => builderPrepare(s.builder, app, commit, log),
  runtime: composeRuntime(commandExecution(log, leaseFd)),
  policy: (app, script, domain, bundle, cwd, resolved) => commandExecution(log)(policy(app, script, domain, bundle), { cwd, env: {}, stdin: resolved }),
  secrets: appSecrets,
  workdir: (bundle, images) => {
    writeFileSync(join(scratch, imagesFile), images);
    bundle.compose.forEach((file) => {
      const path = join(scratch, appFiles, file.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, file.content);
    });
    return Promise.resolve(scratch);
  },
  writeRoutes: (cwd, content) => {
    writeFileSync(join(cwd, routesFile), content);
    return Promise.resolve();
  },
  record: (app, commit, images) => {
    const dir = join(s.platformDir, "releases", app.name);
    mkdirSync(dir, { recursive: true });
    replaceFile(join(dir, releaseName(new Date(), commit)), images);
    return Promise.resolve();
  },
  diskFree: () => {
    const disk = statfsSync(runsDir(s));
    return disk.bavail * disk.bsize;
  },
  lastRelease: (app) => releasesOf(s.platformDir, app.name)[0]?.sha,
  logs: (app) => commandExecution(log, leaseFd)(appLogs(app), { cwd: "/", env: {} }),
  replacing: () => {
    const run = meta(runsDir(s), who, id);
    if (run !== undefined) writeMeta(runsDir(s), who, { ...run, replaced: true });
    return Promise.resolve();
  },
  status: async (app, commit, context, state, description) => {
    const repo = forgeRepo(app.repo);
    if (repo === undefined) {
      log(`(no commit status: ${app.repo} is on no forge kayra knows)`);
      return;
    }
    const posted = await forge(repo, token("GIT_TOKEN"), fetch).postStatus(commit, { context, state, description, target: runPage(s, who, id) });
    if (!posted.ok) log(`(commit status ${context} not posted: ${posted.error})`);
  },
  probe,
  pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  copies: copyEffects(s, log, leaseFd),
});

/** Where a run of this server deploys. */
export const siteOf = (s: Settings) => Object.freeze({ appsDir: s.appsDir, policyScript: s.policyScript, blueGreenPolicyScript: s.blueGreenPolicyScript, domain: s.domain });

/** What a run over databases does: `fx` is the same run's as a deploy, which a restore ends with. */
export const databaseEffects = (s: Settings, fx: Effects, log: (line: string) => void, leaseFd?: number) => {
  const exec = commandExecution(log, leaseFd);
  const here = { cwd: "/", env: {} } as const;
  return typed<DatabaseEffects>({
    log,
    running: async (app) => {
      const listed = await exec(["docker", "ps", "--no-trunc", "--filter", "label=com.docker.compose.project", "--format", runningFormat], { ...here, capture: true });
      return listed.code === 0 ? ok<readonly Running[]>(parseRunning(app, listed.stdout)) : err("docker did not say what runs");
    },
    database: (action, container, database, file) => exec(["bash", s.databaseScript, action, container, database, file], here),
    exists: existsSync,
    diskFree: fx.diskFree,
    stop: (containers) => exec(["docker", "stop", ...containers], here),
    clear: (app) => { rmSync(join(s.platformDir, "backups", "restore", app.name), { recursive: true, force: true }); },
    lastRelease: fx.lastRelease,
    replacing: fx.replacing,
    deploy: (app, commit) => deploy(app, commit, siteOf(s), fx),
  });
};

const defaultCertificate = "TRAEFIK DEFAULT CERT";

/** The certificate Traefik serves for a host; its chain is verify's business, its end is ours. */
const certificateOf = (host: string) =>
  new Promise<Validity>((resolve) => {
    const socket = connect({ host: "traefik", port: 443, servername: host, rejectUnauthorized: false, timeout: 10_000 }, () => {
      const certificate = socket.getPeerCertificate();
      resolve(certificate.subject.CN === defaultCertificate
        ? { kind: "unknown", why: "Traefik has none for it yet" }
        : { kind: "until", at: Date.parse(certificate.valid_to) });
      socket.end();
    });
    const failed = (why: string) => {
      resolve({ kind: "unknown", why });
      socket.destroy();
    };
    socket.on("error", (error: { readonly message: string }) => { failed(error.message); });
    socket.on("timeout", () => { failed("no answer"); });
  });

/** What the expiry job asks: the forges, with the platform's tokens, and Traefik. */
export const expiryWorld: ExpiryWorld = {
  ask: async (url, headers) => {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      const body = await response.text();
      const json: unknown = response.headers.get("content-type")?.includes("json") === true ? JSON.parse(body) : undefined;
      return typed<Answered>({ status: response.status, header: (name) => response.headers.get(name) ?? undefined, json });
    } catch {
      return undefined;
    }
  },
  token,
  certificate: certificateOf,
};
