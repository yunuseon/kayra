import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { appName } from "../src/core/fleet/brand.ts";
import type { Server } from "../src/core/fleet/model.ts";
import { appBackups, appRestore } from "../src/core/recipes/backup.ts";
import { must, server } from "./support.ts";

const shop = must(appName("shop"));
const on = (target: string, vars: string): Server =>
  server("prod", `target: ${target}\ndomain: shop.example\napps: [{name: shop, repo: https://git.example/shop.git}]`, { vars });
const backed = 'restic_backup: {dir: /opt/backup, repository: "sftp:backup-target:lab", schedule: "0 3 * * *", restore_test_schedule: "0 5 1 * *", paths: [], app_databases: "30 2 * * *"}\n';

test("a server that does not back up app databases says how to turn it on", () => {
  const plain = on("hetzner", "deploy_poll: 17 * * * *\n");
  const refused = appBackups(plain, shop);
  strictEqual(!refused.ok && refused.error.includes("restic_backup.app_databases"), true);
  strictEqual(appRestore(plain, shop, "latest").ok, false);
});

test("a restore fetches the snapshot, then has the deployer put it in place; on a real server the app's name is typed first", () => {
  const kinds = (target: string): readonly string[] => must(appRestore(on(target, backed), shop, "0123abcd")).map((step) => step.kind);
  deepStrictEqual(kinds("hetzner"), ["confirm", "run", "run"]);
  deepStrictEqual(kinds("multipass"), ["run", "run"]);
  const commands = must(appRestore(on("multipass", backed), shop, "0123abcd")).flatMap((step) => (step.kind === "run" ? [step.argv.filter((arg) => typeof arg === "string").slice(-4).join(" ")] : []));
  deepStrictEqual(commands, ["/opt/backup/app-databases.sh fetch shop 0123abcd", "kayra-deployer ctl restore shop"]);
});
