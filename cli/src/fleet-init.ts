import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { absolutePath, domainSchema, serverNameSchema } from "./core/fleet/brand.ts";
import { findFleetRoot } from "./core/fleet/load.ts";
import { planFleet } from "./core/fleet-init/plan.ts";
import { err, ok } from "./lib/result.ts";

const input = z.strictObject({ root: z.string().min(1), server: serverNameSchema, domain: domainSchema });

const random = (bytes: number) => randomBytes(bytes).toString("hex");

/** Files a repository may have already: its package.json stays, its .gitignore is added to. */
const shared = ["package.json", ".gitignore"];

const run = () => {
  const request = input.safeParse(JSON.parse(process.argv[2] ?? "null"));
  if (!request.success) return err("invalid init request");
  const { server, domain } = request.data;
  const root = absolutePath(request.data.root);
  if (!root.ok) return root;
  const around = findFleetRoot(root.value);
  if (around.ok) return err(`${around.value} is a fleet already; another server is another folder in its servers/`);
  const files = planFleet(server, domain, { sessionSecret: random(32), storageKey: random(32), webhookSecret: random(32), password: random(12), salt: random(16) });
  const at = (path: string) => join(root.value, path);
  const taken = files.find((file) => !shared.includes(file.path) && existsSync(at(file.path)));
  if (taken !== undefined) return err(`${taken.path} exists already; move it away to start a fleet here`);
  mkdirSync(root.value, { recursive: true });
  const inRepository = spawnSync("git", ["-C", root.value, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" }).status === 0;
  if (!inRepository && spawnSync("git", ["init", "--quiet", "--initial-branch=main", root.value], { stdio: "inherit" }).status !== 0) return err("git init failed");
  const said = files.map((file) => {
    if (shared.includes(file.path) && existsSync(at(file.path))) {
      if (file.path !== ".gitignore") return `· ${file.path}: kept as it is`;
      appendFileSync(at(file.path), `\n${file.content}`);
      return `✓ ${file.path}: added to`;
    }
    mkdirSync(dirname(at(file.path)), { recursive: true });
    writeFileSync(at(file.path), file.content, { flag: "wx", ...(file.secret === true ? { mode: 0o600 } : {}) });
    return `✓ ${file.path}`;
  });
  return ok(Object.freeze([...(inRepository ? [] : ["✓ a git repository"]), ...said]));
};

const result = run();
if (result.ok) process.stdout.write(`${result.value.join("\n")}\n`);
else {
  process.stderr.write(`${result.error}\n`);
  // eslint-disable-next-line functional/immutable-data -- exit after flushing diagnostics
  process.exitCode = 1;
}
