import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { absolutePath, fleetRoot } from "../core/fleet/brand.ts";
import { loadFleet } from "../core/fleet/load.ts";
import { infrastructureReleaseSchema, type InfrastructureJobRequest } from "../contracts/infrastructure-job.ts";
import { openInfrastructureJobs } from "../server/infrastructure-runner/job-store.ts";
import { withVerifiedRelease } from "./release.ts";

const absolute = z.string().regex(/^\/[^\r\n]+$/);
const engine = z.string().regex(/^[a-f0-9]{40}$/);
const identity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,127}$/);
const workerProperties = {
  database: absolute, fleetDirectory: absolute, fleetCommit: engine,
  home: absolute.regex(/^\/[A-Za-z0-9_./-]+$/), principal: identity, fleet: identity,
  results: absolute.optional(),
  grants: z.array(z.strictObject({ principal: identity, server: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    actions: z.array(z.enum(["plan", "inspect", "execute", "interrupt"])).readonly() }).readonly()).readonly(),
};
export const workerSchema = z.union([
  z.strictObject({ ...workerProperties, kayraDirectory: absolute, kayraCommit: engine }).readonly(),
  z.strictObject({ ...workerProperties, release: infrastructureReleaseSchema, artifact: absolute, dependencies: absolute }).readonly(),
]);

export type Worker = z.infer<typeof workerSchema>;
type AuthenticatedRun = Readonly<{ request: InfrastructureJobRequest; actor: string; id: number }>;
type Store = ReturnType<typeof openInfrastructureJobs>;

const execute = promisify(execFile);
const checkCheckout = async (directory: string, commit: string) => {
  const cleanGit = { PATH: process.env["PATH"], LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = async (args: readonly string[]) => (await execute("git", args, { cwd: directory, timeout: 10_000, env: cleanGit })).stdout.trim();
  if (await git(["rev-parse", "HEAD"]) !== commit || await git(["status", "--porcelain"]) !== "") {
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
  const hostKey = inventory.port === "22" ? inventory.host : `[${inventory.host}]:${String(inventory.port)}`;
  await execute("ssh-keygen", ["-F", hostKey, "-f", join(config.home, ".ssh", "known_hosts")], { timeout: 5000 })
    .catch(() => { throw new Error("The target has no pinned SSH host key"); });
};

type PreviewOptions = Readonly<{ output: "inherit" | number; signal?: AbortSignal }>;

export const preview = (
  config: Worker, request: InfrastructureJobRequest, entry: string, { output, signal }: PreviewOptions = { output: "inherit" },
) => new Promise<number | null>((resolve, reject) => {
  const knownHosts = join(config.home, ".ssh", "known_hosts");
  if (readFileSync(knownHosts, "utf8").trim() === "") throw new Error("A pinned SSH known_hosts file is required");
  const child = spawn(process.execPath, [entry, "plan", request.server], {
    cwd: config.fleetDirectory,
    stdio: ["ignore", output, output],
    detached: signal !== undefined,
    env: { HOME: config.home, PATH: process.env["PATH"], LANG: "C.UTF-8", CI: "1", PYTHONDONTWRITEBYTECODE: "1",
      ANSIBLE_HOST_KEY_CHECKING: "True", ANSIBLE_NOCOLOR: "1",
      ANSIBLE_SSH_ARGS: `-o StrictHostKeyChecking=yes -o UserKnownHostsFile=${knownHosts} -o GlobalKnownHostsFile=/dev/null -o BatchMode=yes`,
    },
  });
  // The whole process group: Ansible and its SSH connections must not outlive a stopped plan.
  const kill = (name: "SIGINT" | "SIGKILL") => { try { if (child.pid !== undefined) process.kill(-child.pid, name); } catch { /* already gone */ } };
  const stop = () => { kill("SIGINT"); setTimeout(() => { kill("SIGKILL"); }, 10_000).unref(); };
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted === true) stop();
  child.once("error", reject);
  child.once("close", (code) => {
    signal?.removeEventListener("abort", stop);
    resolve(signal?.aborted === true ? null : code);
  });
});

export const work = async (
  store: Store, config: Worker, run: AuthenticatedRun,
  prepare = async (request: InfrastructureJobRequest) => {
    await checkCheckout(config.fleetDirectory, request.fleetCommit);
    if ("kayraCommit" in config) await checkCheckout(config.kayraDirectory, config.kayraCommit);
    await checkHostPin(config, request);
  },
  executePlan = (...args: readonly [Worker, InfrastructureJobRequest, string]) => preview(...args),
) => {
  const { request } = run;
  const engineMatches = "release" in config ? request.engine.kind === "release" &&
    request.engine.version === config.release.version && request.engine.sha256 === config.release.sha256 :
    request.engine.kind === "source" && request.engine.commit === config.kayraCommit;
  if (request.operation !== "plan" || !engineMatches || request.fleetCommit !== config.fleetCommit) {
    throw new Error("The lab worker accepts only a plan for its pinned fleet and Kayra engine");
  }
  const offered = store.submit(run.actor, request);
  if (!offered.ok) throw new Error(offered.error);
  const receipt = offered.value;
  const auditRef = "forgejo:" + String(run.id);
  if (receipt.state !== "accepted") return receipt;
  await prepare(request);
  const start = async (entry: string) => {
    const permission = store.start(config.principal, receipt.jobId);
    if (!permission.ok) {
      const current = store.lookup(run.actor, request.requestId);
      if (!current.ok || current.value.state === "accepted") throw new Error(permission.error);
      return current.value;
    }
    const outcome = await executePlan(config, request, entry).catch(() => null);
    const finished = outcome === null ? store.interrupt(config.principal, receipt.jobId, config.principal, auditRef) :
      store.complete(config.principal, receipt.jobId, outcome);
    if (!finished.ok) throw new Error(finished.error);
    return finished.value;
  };
  return "release" in config ? withVerifiedRelease(config.release, config.artifact, config.dependencies, start) :
    start(join(config.kayraDirectory, "cli/src/main.ts"));
};
