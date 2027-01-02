import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { owner as mintOwner, runId, type AppName, type Owner, type RunId } from "../brand.ts";
import { ended, expired, parseMeta, releases, type RunMeta } from "./records.ts";
import { typed } from "../../lib/typed.ts";

/** runs/: <owner>/<id>/{meta.json,log}. Only the deployer writes there; the builder's pages and ctl read it. */

const entries = (dir: string) => (existsSync(dir) ? readdirSync(dir).toSorted() : typed<readonly string[]>([]));

export const owners = (runs: string) =>
  Object.freeze(entries(runs).flatMap((name) => {
    const minted = mintOwner(name);
    return minted.ok ? Object.freeze([minted.value]) : Object.freeze([]);
  }));

export const meta = (runs: string, who: Owner, id: RunId) => {
  const path = join(runs, who, id, "meta.json");
  if (!existsSync(path)) return undefined;
  try {
    return parseMeta(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
};

/** Newest first. */
export const runsOf = (runs: string, who: Owner) =>
  Object.freeze(entries(join(runs, who)).toReversed().flatMap((name) => {
    const id = runId(name);
    const found = id.ok ? meta(runs, who, id.value) : undefined;
    return found === undefined ? Object.freeze([]) : Object.freeze([found]);
  }));

export const log = (runs: string, who: Owner, id: RunId) => {
  const path = join(runs, who, id, "log");
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
};

/** A file whole or not at all: a full disk or a kill leaves the one before it, never half of this one. */
export const replaceFile = (path: string, content: string) => {
  writeFileSync(`${path}.tmp`, content);
  renameSync(`${path}.tmp`, path);
};

/** A run's meta.json, as it begins and again as it ends. */
export const writeMeta = (runs: string, who: Owner, run: RunMeta) => {
  const dir = join(runs, who, run.id);
  mkdirSync(dir, { recursive: true });
  replaceFile(join(dir, "meta.json"), JSON.stringify(run));
};

/** Runs a restart cut short: they never end otherwise, and whoever follows one would wait forever. */
export const abandonInterruptedRuns = (runs: string, now: () => string) => {
  owners(runs).forEach((who) => {
    runsOf(runs, who)
      .filter((run) => !ended(run.state))
      .forEach((run) => {
        writeMeta(runs, who, { ...run, state: "failure", error: "the deployer restarted before this run ended", finished: now(), interrupted: run.state === "queued" ? "waiting" : "running" });
      });
  });
};

/** An app's releases, newest first: what rollback offers. */
export const releasesOf = (platformDir: string, app: AppName) => {
  const dir = join(platformDir, "releases", app);
  return releases(existsSync(dir) ? readdirSync(dir) : []);
};

/** A line of a run's log, stamped with the time of day. On a full disk the line goes to the container's log: a run must not end, half done, over what it says. */
export const appendLog = (runs: string, who: Owner, id: RunId, line: string) => {
  try {
    appendFileSync(join(runs, who, id, "log"), `${new Date().toISOString().slice(11, 19)} ${line}\n`);
  } catch (error) {
    console.error(`${who}/${id}: ${line} (not in its log: ${String(error)})`);
  }
};

/** An owner's runs beyond the newest `keep`, gone. */
export const prune = (runs: string, who: Owner, keep: number) => {
  expired(readdirSync(join(runs, who)), keep).forEach((old) => {
    rmSync(join(runs, who, old), { recursive: true, force: true });
  });
};
