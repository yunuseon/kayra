import type { IncomingHttpHeaders } from "node:http";
import type { Result } from "../../lib/result.ts";
import type { Sha } from "../brand.ts";
import { forgejo } from "./forgejo.ts";
import { github } from "./github.ts";
import { gitlab } from "./gitlab.ts";
import type { ForgeRepo, Kind } from "../../lib/forge-repo.ts";

export type State = "pending" | "success" | "failure" | "error";
export type Context = "kayra/build" | "kayra/deploy";

export type CommitStatus = { readonly context: Context; readonly state: State; readonly description: string; readonly target: string };

/** What the deployer needs of the forge an app's repository lives on. */
export type Forge = {
  /** Fails with "no answer" or "HTTP <status>". */
  readonly postStatus: (commit: Sha, status: CommitStatus) => Promise<Result<void, string>>;
};

export type Fetch = (
  url: string,
  init: { readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body: string },
) => Promise<{ readonly ok: boolean; readonly status: number }>;

/** How long something issued still works, as its issuer says; `at` in milliseconds since 1970. */
export type Validity =
  | { readonly kind: "until"; readonly at: number }
  | { readonly kind: "lasting" }
  | { readonly kind: "refused" }
  | { readonly kind: "unknown"; readonly why: string };

/** A GET; undefined when nothing answered. */
export type Ask = (url: string, headers: Readonly<Record<string, string>>) => Promise<Answered | undefined>;
export type Answered = { readonly status: number; readonly header: (name: string) => string | undefined; readonly json: unknown };

/** One forge: its API with the platform's token, and how its push webhooks prove they carry the platform's secret. */
export type Adapter = {
  readonly api: (repo: ForgeRepo, token: string, fetch: Fetch) => Forge;
  readonly signed: (secret: string, body: Buffer, headers: IncomingHttpHeaders) => boolean;
  /** When the token runs out, asked with the token itself. */
  readonly validity: (origin: string, token: string, ask: Ask) => Promise<Validity>;
};

const adapters: Readonly<Record<Kind, Adapter>> = { github, forgejo, gitlab };

export const forge = (repo: ForgeRepo, token: string, fetch: Fetch) => adapters[repo.kind].api(repo, token, fetch);

export const validity = (kind: Kind, origin: string, token: string, ask: Ask) => adapters[kind].validity(origin, token, ask);

export const signed = (repo: ForgeRepo, secret: string, body: Buffer, headers: IncomingHttpHeaders) =>
  adapters[repo.kind].signed(secret, body, headers);
