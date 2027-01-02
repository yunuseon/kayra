import type { AppName } from "../fleet/brand.ts";
import type { Server } from "../fleet/model.ts";
import { run, type Plan, type Step } from "../plan/model.ts";
import { err, flatMap, map, ok } from "../../lib/result.ts";
import { ansibleEnv, ansiblePath, inventory, reachable, withSecrets, type Engine } from "./steps.ts";
import { deployer } from "./apps.ts";
import { sshArgv, sshTo } from "./ssh.ts";

/**
 * The restic-backup role's restore test: the latest backup, restored to a scratch dir and checked.
 * It runs on the server, detached; kayra follows its log over SSH. Stopping kayra stops only the
 * following, and running it again while a test runs follows that one instead of starting another.
 */
export const backupTest = (engine: Engine, server: Server) => {
  if (server.backupDir === undefined) return err(`${server.name} has no restic_backup.dir in its vars.yml`);
  if (server.inventory === undefined) return err(`no inventory for '${server.name}' — provision it first.`);
  return ok<Plan>([
    ...reachable(engine, server),
    withSecrets(run(
      "Start the restore test",
      ["ansible-playbook", "-i", inventory(server), ansiblePath(engine, "playbooks", "restore-test.yml"), "-e", `server_dir=${server.dir}`],
      ansibleEnv(engine, {}),
    ), server),
    { kind: "note", text: "Following the restore test. Ctrl-C stops following, not the test." },
    run(
      "Follow the restore test",
      sshArgv(server.inventory, ["-o", "StrictHostKeyChecking=accept-new"], ["sh", `${server.backupDir}/follow-restore-test.sh`]),
    ),
  ]);
};

/** The backup's side of an app's databases, on the server, as its SSH user (in the docker group). */
const appDatabases = (server: Server, ...args: readonly string[]) => {
  if (server.backupDir === undefined || !server.backsUpDatabases) return err(`${server.name} backs up no app databases: restic_backup.app_databases in its vars.yml turns it on`);
  return sshTo(server, ["sh", `${server.backupDir}/app-databases.sh`, ...args]);
};

/** The snapshots an app's databases can come back from. */
export const appBackups = (server: Server, app: AppName) =>
  map(appDatabases(server, "list"), (argv) => ok<Plan>([
    run(`Backups of ${server.name}'s app databases`, argv),
    { kind: "note", text: `kayra app restore ${server.name} ${app} SNAPSHOT brings ${app}'s databases back as that one holds them` },
  ]).value);

/**
 * An app's databases as a snapshot holds them: fetched from the repository by
 * the backup, then put in place by the deployer (deployer/runs/databases.ts),
 * which keeps what they held until now beside them.
 */
export const appRestore = (server: Server, app: AppName, snapshot: string) =>
  flatMap(appDatabases(server, "fetch", app, snapshot), (fetch) => map(deployer(server, { kind: "restore", app }), (restore) => ok<Plan>([
    ...(server.target === "multipass" ? [] : [{
      kind: "confirm",
      warning: `This puts ${app}'s databases on '${server.name}' back to snapshot ${snapshot}: what was written since is no longer in use, and ${app} stops for a moment.`,
      expect: app,
    } satisfies Step]),
    run(`Fetch ${app}'s databases from snapshot ${snapshot}`, fetch),
    ...restore,
  ]).value));
