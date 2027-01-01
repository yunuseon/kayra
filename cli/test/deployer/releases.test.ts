import { deepStrictEqual, throws } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { releasesOf } from "../../src/deployer/runs/store.ts";
import { commit, name } from "./support.ts";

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
