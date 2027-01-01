import type { AppName } from "../brand.ts";
import { iso, type Check, type Release, type RunMeta, type RunState } from "../runs/records.ts";
import { typed } from "../../lib/typed.ts";

/**
 * What `ctl … --json` answers, for kayra on the operator's machine to draw:
 * plain data, every time in ISO 8601. Between a kayra bump and the server's
 * deploy a newer kayra may ask an older ctl, so kayra prints anything else as it came.
 */
export type RunAnswer = {
  readonly id: string;
  readonly state: RunState;
  readonly why: string;
  readonly what: string;
  readonly sha?: string;
  readonly started: string;
  readonly finished?: string;
  readonly error?: string;
  readonly urls?: readonly string[];
  readonly checks?: readonly Check[];
};

export type Deployed = { readonly sha: string; readonly time: string };

/** `ctl runs <app> --json`: the newest runs first, and what runs now; `lastGood` instead where a failed deploy replaced it. */
export type RunsAnswer = { readonly app: string; readonly live?: Deployed; readonly lastGood?: Deployed; readonly runs: readonly RunAnswer[] };

/** `ctl rollback <app> --json`: every release, newest first; the first is live, or none is after a deploy that failed partway. */
export type ReleasesAnswer = { readonly app: string; readonly releases: readonly (Deployed & { readonly live: boolean })[] };

const deployed = (release: Release) => typed<Deployed>({ sha: release.sha, time: iso(release.time) });

/** One run as data: `ctl runs --json` lists them, `ctl deploy --json` answers with the one it followed. */
export const runAnswer = (run: RunMeta) => typed<RunAnswer>({
  id: run.id,
  state: run.state,
  why: run.why,
  what: run.what,
  ...(run.sha === undefined ? {} : { sha: run.sha }),
  started: run.started,
  ...(run.finished === undefined ? {} : { finished: run.finished }),
  ...(run.error === undefined ? {} : { error: run.error }),
  ...(run.urls === undefined ? {} : { urls: run.urls }),
  ...(run.checks === undefined ? {} : { checks: run.checks }),
});

export const runsAnswer = (app: AppName, runs: readonly RunMeta[], newest: Release | undefined, live: Release | undefined) => typed<RunsAnswer>({
  app,
  ...(live !== undefined ? { live: deployed(live) } : newest !== undefined ? { lastGood: deployed(newest) } : {}),
  runs: runs.map(runAnswer),
});

export const releasesAnswer = (app: AppName, releases: readonly Release[], live: Release | undefined) => typed<ReleasesAnswer>({
  app,
  releases: releases.map((release) => ({ ...deployed(release), live: release === live } as const)),
});
