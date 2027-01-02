import type { AbsolutePath, CommitId, Host, Port, RemotePath } from "../fleet/brand.ts";
import type { Inventory } from "../fleet/model.ts";
import type { Result } from "../../lib/result.ts";
import type { Change, Reach } from "./model.ts";

/** OpenTofu's state, as status reads it. */
export type Tofu = {
  /** The resources in a terraform/ directory's state, or why it could not be read. */
  readonly state: (dir: AbsolutePath) => Promise<Result<readonly string[], string>>;
  readonly output: (dir: AbsolutePath, name: string) => Promise<string | undefined>;
};

/** The network, as status probes it. */
export type Network = {
  /** A TCP connection to a port. */
  readonly connect: (host: Host, port: Port) => Promise<Reach>;
  readonly get: (url: string) => Promise<Reach>;
  /** Files on a server, read over SSH as its inventory says: what each holds (nothing where there is no such file), or why SSH failed. */
  readonly read: (inventory: Inventory, paths: readonly RemotePath[]) => Promise<Result<readonly string[], string>>;
  /** What a shell script prints on a server, or why SSH failed. */
  readonly run: (inventory: Inventory, script: string) => Promise<Result<string, string>>;
};

/** What servers are compared with: origin's main, or this checkout's commit in a fleet without an origin. */
export type Base = { readonly ref: string; readonly fetched: boolean };

/** The fleet's git history, as status reads it. */
export type History = {
  /** Asks origin for its main first. */
  readonly base: () => Promise<Base>;
  /** The changes to some of the fleet's paths after a commit, or why they cannot be known. */
  readonly since: (commit: CommitId, base: Base, paths: readonly string[]) => Promise<Result<readonly Change[], string>>;
};
