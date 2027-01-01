import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { liveRelease, releases, type RunMeta } from "../../src/deployer/runs/records.ts";
import { releasesOf } from "../../src/deployer/runs/store.ts";
import { commit, name, rid } from "./support.ts";

test("an app's releases are read newest first; what is not a release record is passed over", () => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-release-read-"));
  const app = name("shop");
  const path = join(dir, "releases", app);
  try {
    deepStrictEqual(releasesOf(dir, app), []);
    mkdirSync(path, { recursive: true });
    deepStrictEqual(releasesOf(dir, app), []);
    writeFileSync(join(path, "unrecognized"), "");
    deepStrictEqual(releasesOf(dir, app), []);
    writeFileSync(join(path, `20261018T100000Z-${commit("a")}.env`), "");
    writeFileSync(join(path, `20261016T080000Z-${commit("b")}.env`), "");
    writeFileSync(join(path, `20261015T080000Z-${commit("a")}.env`), "");
    deepStrictEqual(releasesOf(dir, app), [
      { sha: commit("a"), time: "20261018T100000Z" },
      { sha: commit("b"), time: "20261016T080000Z" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a releases directory that cannot be read is an error, not an app without releases", () => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-release-read-"));
  const app = name("shop");
  try {
    mkdirSync(join(dir, "releases"));
    writeFileSync(join(dir, "releases", app), "not a directory");
    throws(() => releasesOf(dir, app));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the newest release is live, unless a run after it began to replace it and failed", () => {
  const all = releases([`20261018T100000Z-${commit("a")}.env`, `20261016T080000Z-${commit("b")}.env`]);
  const run = (started: string, more: Partial<RunMeta>): RunMeta => ({ id: rid, owner: "shop", what: "deploy main", why: "push", state: "failure", started, ...more });
  const live = (...runs: readonly RunMeta[]) => liveRelease(all, runs)?.sha;
  strictEqual(live(), commit("a"));
  strictEqual(live(run("2026-10-18T11:00:00.000Z", {})), commit("a"), "refused before anything was replaced");
  strictEqual(live(run("2026-10-18T11:00:00.000Z", { replaced: true })), undefined);
  strictEqual(live(run("2026-10-18T12:00:00.000Z", {}), run("2026-10-18T11:00:00.000Z", { replaced: true })), undefined, "a build that failed later mends nothing");
  strictEqual(live(run("2026-10-18T09:59:00.000Z", { replaced: true })), commit("a"), "a later release mended it, or the run recorded it and was not ready");
  strictEqual(live(run("2026-10-18T10:00:00.400Z", { replaced: true })), commit("a"), "a record counts whole seconds");
  strictEqual(live(run("2026-10-18T11:00:00.000Z", { replaced: true, state: "running" })), commit("a"));
  strictEqual(liveRelease([], []), undefined);
});
