import type { AppName, Sha } from "../brand.ts";
import { typed } from "../../lib/typed.ts";
import { restoring } from "./queue.ts";
import type { RunMeta } from "./records.ts";

/** A registered app, and the release that ran last, if it was ever deployed. */
export type Deployed = { readonly app: AppName; readonly live: Sha | undefined };

/**
 * The apps to deploy again as they were: deployed once, yet no container of
 * theirs running now — after a Docker update, a reboot, or anything else that
 * stopped them without kayra.
 */
export const toRestore = (apps: readonly Deployed[], running: (app: AppName) => boolean) =>
  Object.freeze(apps.flatMap((each) => (each.live !== undefined && !running(each.app) ? Object.freeze([{ app: each.app, live: each.live } as const]) : Object.freeze([]))));

/** What becomes of an app whose newest runs a restart cut short. */
export type Resumption = { readonly kind: "none" } | { readonly kind: "live" } | { readonly kind: "again"; readonly ref: string } | { readonly kind: "giveUp" };

/**
 * A deploy the deployer went away from is asked for again, the newest one
 * wanted: it may have left the app half replaced, and its commit was never
 * judged. Once only: a commit that takes the deployer down with it twice would
 * do so forever. A restore of its databases that had already stopped the app
 * leaves the release that ran to start again.
 */
export const resume = (newestFirst: readonly RunMeta[]) => {
  const after = newestFirst.findIndex((run) => run.interrupted === undefined);
  const cut = after === -1 ? newestFirst : newestFirst.slice(0, after);
  const [newest] = cut;
  if (newest?.what === restoring && newest.replaced === true) return typed<Resumption>({ kind: "live" });
  if (newest?.what.startsWith("deploy ") !== true) return typed<Resumption>({ kind: "none" });
  return typed<Resumption>(cut.filter((run) => run.interrupted === "running").length > 1 ? { kind: "giveUp" } : { kind: "again", ref: newest.what.slice("deploy ".length) });
};
