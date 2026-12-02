import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { absolutePath, fleetRoot } from "../core/fleet/brand.ts";
import { loadFleet } from "../core/fleet/load.ts";
import type { InfrastructureJobRequest } from "../contracts/infrastructure-job.ts";
import { openInfrastructureJobs } from "../server/infrastructure-runner/job-store.ts";

const absolute = z.string().regex(/^\/[^\r\n]+$/);
const engine = z.string().regex(/^[a-f0-9]{40}$/);
const identity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,127}$/);
export const workerSchema = z.strictObject({
  database: absolute, fleetDirectory: absolute, kayraDirectory: absolute, kayraCommit: engine, fleetCommit: engine,
  home: absolute.regex(/^\/[A-Za-z0-9_./-]+$/), principal: identity, fleet: identity,
  grants: z.array(z.strictObject({ principal: identity, server: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    actions: z.array(z.enum(["plan", "inspect", "execute", "interrupt"])).readonly() }).readonly()).readonly(),
}).readonly();

type Worker = z.infer<typeof workerSchema>;
type AuthenticatedRun = Readonly<{ request: InfrastructureJobRequest; actor: string; id: number }>;
type Store = ReturnType<typeof openInfrastructureJobs>;

const execute = promisify(execFile);
const checkCheckout = async (directory: string, commit: string) => {
  const cleanGit = { PATH: process.env["PATH"], LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (args: readonly string[]) => execute("git", args, { cwd: directory, timeout: 10_000, env: cleanGit });
  const result = await git(["rev-parse", "HEAD"]);
  if (result.stdout.trim() !== commit || (await git(["status", "--porcelain"])).stdout.trim() !== "") {
    throw new Error("Trusted checkout is dirty or does not match the recorded revision");
  }
};

const checkHostPin = async (config: Worker, request: InfrastructureJobRequest) => {
  const root = absolutePath(config.fleetDirectory);
  if (!root.ok) throw new Error(root.error);
  const loaded = loadFleet(fleetRoot(root.value));
  if (!loaded.ok) throw new Error(loaded.error);
  const target = loaded.value.servers.find((server) => server.name === request.server);
  const inventory = target?.inventory;
  if (target?.target !== "home" || target.hasTerraform || inventory?.host === undefined ||
      inventory.user === undefined || inventory.key === undefined) {
    throw new Error("The lab requires a home target with static SSH inventory and no OpenTofu state");
  }
  const hostKey = inventory.port === 22 ? inventory.host : `[${inventory.host}]:${String(inventory.port)}`;
  await execute("ssh-keygen", ["-F", hostKey, "-f", join(config.home, ".ssh", "known_hosts")], { timeout: 5000 })
    .catch(() => { throw new Error("The target has no pinned SSH host key"); });
};

const preview = (config: Worker, request: InfrastructureJobRequest) => new Promise<number | null>((resolve, reject) => {
  const knownHosts = join(config.home, ".ssh", "known_hosts");
  if (readFileSync(knownHosts, "utf8").trim() === "") throw new Error("A pinned SSH known_hosts file is required");
  const child = spawn(process.execPath, [join(config.kayraDirectory, "cli/src/main.ts"), "plan", request.server], {
    cwd: config.fleetDirectory,
    stdio: ["ignore", "inherit", "inherit"],
    env: { HOME: config.home, PATH: process.env["PATH"], LANG: "C.UTF-8", CI: "1", PYTHONDONTWRITEBYTECODE: "1",
      ANSIBLE_HOST_KEY_CHECKING: "True", ANSIBLE_NOCOLOR: "1",
      ANSIBLE_SSH_ARGS: `-o StrictHostKeyChecking=yes -o UserKnownHostsFile=${knownHosts} -o GlobalKnownHostsFile=/dev/null -o BatchMode=yes`,
    },
  });
  child.once("error", reject);
  child.once("close", resolve);
});

export const work = async (
  store: Store, config: Worker, run: AuthenticatedRun,
  prepare = async (request: InfrastructureJobRequest) => {
    await Promise.all([checkCheckout(config.fleetDirectory, request.fleetCommit), checkCheckout(config.kayraDirectory, config.kayraCommit)]);
    await checkHostPin(config, request);
  },
  executePlan = preview,
) => {
  const { request } = run;
  if (request.operation !== "plan" || request.engine.kind !== "source" || request.engine.commit !== config.kayraCommit || request.fleetCommit !== config.fleetCommit) {
    throw new Error("The lab worker accepts only a plan for its pinned fleet and Kayra commits");
  }
  const offered = store.submit(run.actor, request);
  if (!offered.ok) throw new Error(offered.error);
  const receipt = offered.value;
  const auditRef = "forgejo:" + String(run.id);
  if (receipt.state !== "accepted") return receipt;
  await prepare(request);
  const permission = store.start(config.principal, receipt.jobId);
  if (!permission.ok) {
    const current = store.lookup(run.actor, request.requestId);
    if (!current.ok || current.value.state === "accepted") throw new Error(permission.error);
    return current.value;
  }
  const outcome = await executePlan(config, request).catch(() => null);
  const finished = outcome === null ? store.interrupt(config.principal, receipt.jobId, config.principal, auditRef) :
    store.complete(config.principal, receipt.jobId, outcome);
  if (!finished.ok) throw new Error(finished.error);
  return finished.value;
};
