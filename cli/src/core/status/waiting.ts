import type { Server } from "../fleet/model.ts";
import { commitId, type CommitId } from "../fleet/brand.ts";
import type { Result } from "../../lib/result.ts";
import { typed } from "../../lib/typed.ts";
import type { Change, Waiting } from "./model.ts";
import type { Base, History } from "./ports.ts";

/** What of the fleet each of a server's two records covers: setup's, and on a platform server the apps'. */
export const coveredPaths = (server: Server) => {
  const own = `servers/${server.name}`;
  return {
    setup: Object.freeze([
      "servers/defaults.yml",
      own,
      ...server.roles.map((role) => `roles/${role}`),
      // Neither reaches the server by a setup: the apps have their own record, OpenTofu its state.
      ...["apps", "terraform", "inventory.ini", "README.md"].map((not) => `:(exclude)${own}/${not}`),
    ]),
    apps: Object.freeze(["servers/defaults.yml", ...["server.yml", "vars.yml", "secrets.yml", "apps"].map((file) => `${own}/${file}`)]),
  } as const;
};

const commitIn = (text: string) => {
  const commit = commitId(text.trim());
  return commit.ok ? commit.value : undefined;
};

/** Newest first, a change both records miss once. */
const together = (changes: readonly Change[]) =>
  Object.freeze(changes.filter((change, index) => changes.findIndex((other) => other.commit === change.commit) === index).toSorted((a, b) => b.at - a.at));

type Recorded = { readonly setup: string; readonly apps: string };

/** The fleet's merged changes a server has not received, by the commits its last setup and apps run recorded. */
export const waitingOf = async (server: Server, recorded: Result<Recorded, string>, history: History, base: Promise<Base>) => {
  if (!recorded.ok) return typed<Waiting>({ kind: "unreadable", reason: recorded.error });
  const setup = commitIn(recorded.value.setup);
  const apps = commitIn(recorded.value.apps);
  // Where setup recorded a commit and apps did not, apps never ran since servers record one: nothing is known of it.
  if (setup === undefined || (server.kind === "platform" && apps === undefined)) return typed<Waiting>({ kind: "unrecorded" });
  const main = await base;
  const paths = coveredPaths(server);
  const since = (commit: CommitId, covered: readonly string[]) => history.since(commit, main, covered);
  const [host, registered] = await Promise.all([since(setup, paths.setup), apps === undefined ? undefined : since(apps, paths.apps)]);
  if (!host.ok) return typed<Waiting>({ kind: "unreadable", reason: host.error });
  if (registered?.ok === false) return typed<Waiting>({ kind: "unreadable", reason: registered.error });
  return typed<Waiting>({ kind: "known", changes: together([...host.value, ...(registered?.value ?? [])]), fetched: main.fetched });
};
