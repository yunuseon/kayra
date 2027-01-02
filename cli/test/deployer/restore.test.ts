import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { RunMeta } from "../../src/deployer/runs/records.ts";
import { resume, toRestore } from "../../src/deployer/runs/restore.ts";
import { commit, name, rid } from "./support.ts";

test("restore: an app deployed once and running nothing now is deployed again at its live release; the rest are left alone", () => {
  const shop = name("shop");
  const blog = name("blog");
  const fresh = name("fresh");
  deepStrictEqual(
    toRestore(
      [{ app: shop, live: commit("a") }, { app: blog, live: commit("b") }, { app: fresh, live: undefined }],
      (app) => app === blog,
    ),
    [{ app: shop, live: commit("a") }],
  );
});

test("resume: a deploy cut short is asked for again, the newest one wanted, and once only", () => {
  const ended: RunMeta = { id: rid, owner: "shop", what: "deploy main", why: "push", state: "success", started: "2026-10-18T09:58:48.000Z" };
  const running: RunMeta = { ...ended, state: "failure", interrupted: "running" };
  const waiting: RunMeta = { ...running, what: "deploy v2", interrupted: "waiting" };
  deepStrictEqual(resume([]), { kind: "none" });
  deepStrictEqual(resume([ended, running]), { kind: "none" });
  deepStrictEqual(resume([running, ended]), { kind: "again", ref: "main" });
  deepStrictEqual(resume([waiting, running, ended]), { kind: "again", ref: "v2" });
  deepStrictEqual(resume([running, running, ended]), { kind: "giveUp" });
  deepStrictEqual(resume([{ ...running, what: "gc" }]), { kind: "none" });
});
