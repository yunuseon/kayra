import { execFile } from "node:child_process";
import { commitId, type FleetRoot } from "../fleet/brand.ts";
import type { Change } from "../status/model.ts";
import type { Base, History } from "../status/ports.ts";
import { all, err, map } from "../../lib/result.ts";
import { typed } from "../../lib/typed.ts";

type Said = { readonly passed: boolean; readonly stdout: string };

const git = (root: FleetRoot, args: readonly string[], ms: number) =>
  new Promise<Said>((resolve) => {
    // Status never asks: no password, no passphrase, no host key to confirm.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: `${process.env["GIT_SSH_COMMAND"] ?? "ssh"} -o BatchMode=yes` };
    execFile("git", ["-C", root, ...args], { env, timeout: ms, maxBuffer: 16 * 1024 ** 2 }, (error, stdout) => {
      resolve({ passed: error === null, stdout });
    });
  });

/** A merge by its pull request's name: Forgejo and Gitea put it in the subject, GitHub and GitLab in the body. */
export const titleOf = (subject: string, body: string) => {
  const quoted = /^Merge pull request '(.+)' \((#\d+)\) from /.exec(subject);
  if (quoted !== null) return `${quoted[1] ?? ""} (${quoted[2] ?? ""})`;
  const first = body.trim().split("\n")[0] ?? "";
  const number = /^Merge pull request (#\d+) from /.exec(subject)?.[1];
  if (number !== undefined && first !== "") return `${first} (${number})`;
  return /^Merge branch '.+' into /.test(subject) && first !== "" ? first : subject;
};

/** One entry of the log below: its fields by NUL, which no message holds. */
const entry = ["%H", "%ct", "%s", "%b", "%x01"].join("%x00");

const changeOf = (text: string) => {
  const [id = "", at = "", subject = "", body = ""] = text.split("\0");
  return map(commitId(id.trim()), (commit) => typed<Change>({ commit, at: Number(at), title: titleOf(subject, body) }));
};

/** The fleet's git history, as status reads it; fetching is the one thing it changes. `ms` is how long a fetch may take. */
export const history = (root: FleetRoot, ms: number) =>
  typed<History>({
    base: async () => {
      const remote = await git(root, ["remote", "get-url", "origin"], ms);
      if (!remote.passed) return typed<Base>({ ref: "HEAD", fetched: true });
      const fetched = await git(root, ["fetch", "-q", "origin", "main"], ms);
      const known = await git(root, ["rev-parse", "--verify", "-q", "refs/remotes/origin/main"], ms);
      return typed<Base>({ ref: known.passed ? "refs/remotes/origin/main" : "HEAD", fetched: fetched.passed });
    },
    since: async (commit, base, paths) => {
      const known = await git(root, ["cat-file", "-e", `${commit}^{commit}`], ms);
      if (!known.passed) return err(`its commit ${commit.slice(0, 8)} is not in this checkout`);
      // Along main's own line, a merged pull request is one change, whatever commits it holds.
      const log = await git(root, ["log", "--first-parent", `--format=${entry}`, `${commit}..${base.ref}`, "--", ...paths], ms);
      return log.passed ? all(log.stdout.split("\u0001").filter((text) => text.trim() !== "").map(changeOf)) : err("git log failed");
    },
  });
