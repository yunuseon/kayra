import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { all, attempt, err, ok, type Result } from "../../lib/result.ts";
import { field, type App } from "../../contracts/app-registration.ts";
import { parseRollout, type Rollout } from "../../contracts/rollout.ts";
import { parseRegistrationGeneration, type RegistrationGeneration } from "../../contracts/registration-generation.ts";
import { readPublicRegistrationGeneration } from "../platform/public-registration.ts";
import { registered } from "../platform/legacy-registration.ts";
import { owner, runId, sha, type Sha } from "../../deployer/brand.ts";
import type { Argv } from "../../contracts/process.ts";
import { body, json, send } from "../../lib/http.ts";
import { page, runPage } from "../../deployer/http/page.ts";
import { spawnLines } from "../../deployer/process.ts";
type Env = Readonly<Record<string, string>>;
import { signed } from "../../deployer/forges/forge.ts";
import { forgeRepo } from "../../lib/forge-repo.ts";
import { header, pushedRef, secretMatches } from "../../deployer/http/webhook.ts";
import { typed } from "../../lib/typed.ts";

/**
 * The builder: the half of the deployer that faces app code and the internet.
 * No docker socket, no docker CLI, no app secrets. It clones app repos, builds
 * images through buildkitd, answers forge webhooks and shows the runs; the
 * deployer asks it for bundles and trusts none of what it returns.
 *
 *   :8080  Traefik → deploy.<domain>: POST /hook/<app> (signed per forge, no login), the
 *          runs pages (behind Authelia)
 *   :8081  platform-internal only: POST /resolve, POST /prepare
 */
type Settings = {
  readonly platformDir: string;
  readonly registrations?: string | undefined;
  readonly work: string;
  readonly deployer: string;
  readonly resolveImages: string;
  readonly webhookSecret: () => string;
  readonly gitToken: () => string;
  /** health_token: what a monitor shows to read deploy.<domain>/health; empty, it is no route at all. */
  readonly healthToken: () => string;
  /** The server's `webhooks` setting: off, /hook/<app> is no route at all. */
  readonly webhooks: boolean;
};

const fromFile = (path: string) => () => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");

const settings = (env: NodeJS.ProcessEnv) => {
  const platformDir = env["PLATFORM_DIR"] ?? "/opt/platform";
  return typed<Settings>({
    platformDir,
    registrations: env["KAYRA_PUBLIC_REGISTRATIONS_DIR"],
    work: env["WORK_DIR"] ?? "/work",
    deployer: env["DEPLOYER_URL"] ?? "http://deployer:8090",
    resolveImages: env["RESOLVE_IMAGES"] ?? "/opt/kayra/scripts/platform/resolve-images.sh",
    webhookSecret: () => env["WEBHOOK_SECRET"] ?? "",
    gitToken: fromFile("/run/platform-secrets/GIT_TOKEN"),
    healthToken: fromFile("/run/platform-secrets/HEALTH_TOKEN"),
    webhooks: env["WEBHOOKS"] !== "false",
  });
};

/** git with the platform's token as a header: neither in the clone's config nor in the process list. */
const gitEnv = (token: string) => typed<Env>({
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.extraHeader",
  GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
});

/** A full commit id as it is; otherwise the branch or tag it names (a tag's commit, not the tag object). */
const resolveRef = async (app: App, ref: string, token: string) => {
  const given = sha(ref);
  if (given.ok) return given;
  const exit = await spawnLines(
    ["git", "ls-remote", app.repo, `refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`],
    { env: gitEnv(token), capture: true, timeoutMs: 60_000 },
    () => undefined,
  );
  if (exit.code !== 0) return err(`git ls-remote ${app.repo} failed (exit ${String(exit.code)})`);
  const refs = new Map(
    exit.stdout.split("\n").flatMap((line) => {
      const [commit, name] = line.split("\t");
      return typed<readonly (readonly [string, string])[]>(commit === undefined || name === undefined ? [] : [[name, commit]]);
    }),
  );
  const found = refs.get(`refs/tags/${ref}^{}`) ?? refs.get(`refs/heads/${ref}`) ?? refs.get(`refs/tags/${ref}`);
  return found === undefined ? err(`${ref} is no branch or tag of ${app.repo}`) : sha(found);
};

type Line = (text: string) => void;

const run = async (argv: Argv, options: Parameters<typeof spawnLines>[1], line: Line) => {
  const exit = await spawnLines(argv, options, line);
  return exit.code === 0 ? ok<string>(exit.stdout) : err(`${argv.slice(0, 3).join(" ")} failed (exit ${String(exit.code)})`);
};

const sequence = async (steps: readonly (() => Promise<Result<string, string>>)[]) =>
  steps.reduce<Promise<Result<string, string>>>(async (previous, next) => {
    const so = await previous;
    return so.ok ? next() : so;
  }, Promise.resolve(ok("")));

/** Resolve the registry's manifest digest after ensure has pushed the app image. */
const immutableImage = async (reference: string) => {
  const match = /^localhost:5000\/([^:]+):([a-f0-9]{40})$/.exec(reference);
  if (match?.[1] === undefined || match[2] === undefined) return err("invalid built image reference");
  const response = await fetch(`http://registry:5000/v2/${match[1]}/manifests/${match[2]}`, {
    method: "HEAD",
    headers: { Accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  const digest = response?.headers.get("docker-content-digest");
  return response?.ok === true && digest !== null && digest !== undefined && /^sha256:[a-f0-9]{64}$/.test(digest)
    ? ok(`localhost:5000/${match[1]}@${digest}`) : err("could not resolve the built image digest");
};

const readRollout = async (root: string, indexed: boolean) => {
  const present = await spawnLines(["yq", "-o=json", 'has("rollout")', join(root, "app.yml")], { capture: true }, () => undefined);
  if (present.code !== 0) return err("app.yml: could not validate rollout metadata");
  if (present.stdout.trim() === "false") return ok<Rollout | undefined>(undefined);
  if (!indexed) return err("app.yml: rollout metadata is not yet supported");
  const payload = await spawnLines(["yq", "-o=json", ".rollout", join(root, "app.yml")], { capture: true }, () => undefined);
  if (payload.code !== 0) return err("app.yml: invalid rollout metadata");
  const parsed = attempt(() => parseRollout(JSON.parse(payload.stdout)), () => "invalid rollout metadata");
  return parsed.ok ? parsed : err("app.yml: invalid rollout metadata");
};

/**
 * One app's checkout at a commit, its images built where the registry lacks
 * them (resolve-images.sh, through buildkitd), and the compose files app.yml
 * lists at that commit. A clone per app, kept between runs; the deployer never
 * runs two for the same app at once, and neither does this.
 */
const prepareBundle = async (app: App, commit: Sha, s: Settings, line: Line, registration?: RegistrationGeneration) => {
  const dir = join(s.work, app.name);
  const env = gitEnv(s.gitToken());
  const git = (...args: readonly string[]) => run(["git", "-C", dir, ...args], { env, timeoutMs: 10 * 60_000 }, line);
  mkdirSync(dir, { recursive: true });
  const fresh = !existsSync(join(dir, ".git"));
  const checkedOut = await sequence([
    () => (fresh ? run(["git", "init", "-q", dir], {}, line) : Promise.resolve(ok(""))),
    () => (fresh ? git("remote", "add", "origin", app.repo) : git("remote", "set-url", "origin", app.repo)),
    () => git("fetch", "--quiet", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"),
    async () => {
      const there = await git("checkout", "--quiet", "--force", "--detach", commit);
      return there.ok ? there : sequence([() => git("fetch", "--quiet", "origin", commit), () => git("checkout", "--quiet", "--force", "--detach", commit)]);
    },
    () => git("clean", "-ffdxq"),
  ]);
  if (!checkedOut.ok) return checkedOut;

  const root = join(dir, app.path);
  const rollout = await readRollout(root, registration !== undefined);
  if (!rollout.ok) return rollout;
  const buildEnv: Env = { REGISTRY: "localhost:5000", ...(registration === undefined ? {} : { KAYRA_IMMUTABLE_IMAGES: "true" }) };
  const planned = await run(["bash", s.resolveImages, app.name, root, "--plan"], { env: buildEnv, capture: true }, line);
  if (!planned.ok) return planned;
  const artifacts = planned.value
    .split("\n")
    .filter((row) => row !== "")
    .map((row) => Object.freeze(row.split("\t")));
  const built = await sequence(
    artifacts.map(([name]) => () => {
      line(`── Image ${name ?? "?"}`);
      return run(["bash", s.resolveImages, app.name, root, "--ensure", name ?? ""], { env: buildEnv }, line);
    }),
  );
  if (!built.ok) return built;

  const images = await Promise.all(artifacts.map(async ([, variable, ref]) => {
    if (variable === undefined || ref === undefined) return err("invalid image plan");
    if (registration === undefined) return ok(Object.freeze({ variable, ref }));
    const pinned = await immutableImage(ref);
    return pinned.ok ? ok(Object.freeze({ variable, ref: pinned.value })) : pinned;
  }));
  const checkedImages = all(images);
  if (!checkedImages.ok) return checkedImages;

  const listed = await run(["yq", "-o=json", ".compose // []", join(root, "app.yml")], { capture: true }, line);
  if (!listed.ok) return listed;
  const files: unknown = JSON.parse(listed.value);
  if (!Array.isArray(files) || !files.every((file): file is string => typeof file === "string")) return err("app.yml: compose is not a list of paths");
  const outside = files.find((file) => file.startsWith("/") || file.split("/").includes(".."));
  if (outside !== undefined) return err(`app.yml: compose file ${outside} is outside the app`);
  const missing = files.find((file) => !existsSync(join(root, file)));
  if (missing !== undefined) return err(`app.yml: compose file ${missing} does not exist at ${commit}`);
  const routes = await run(["yq", "-o=json", ".routes // []", join(root, "app.yml")], { capture: true }, line);
  if (!routes.ok) return routes;
  const routed: unknown = JSON.parse(routes.value);
  const copies = await run(["yq", "-o=json", ".blue_green", join(root, "app.yml")], { capture: true }, line);
  if (!copies.ok) return copies;
  const blueGreen: unknown = JSON.parse(copies.value);
  return ok<unknown>({
    sha: commit,
    ...(rollout.value === undefined ? {} : { rollout: rollout.value }),
    ...(registration === undefined ? {} : { registration }),
    images: checkedImages.value,
    compose: files.map((file) => ({ path: file, content: readFileSync(join(root, file), "utf8") } as const)),
    routes: routed,
    ...(blueGreen === null ? {} : { blue_green: blueGreen }),
  });
};

// Each app has one mutable checkout inside this builder process.
const preparations = new Map<string, Promise<void>>();

export const prepare = (app: App, commit: Sha, s: Settings, line: Line, registration?: RegistrationGeneration) => {
  const key = join(s.work, app.name);
  const result = (preparations.get(key) ?? Promise.resolve()).then(() => prepareBundle(app, commit, s, line, registration));
  const settled = result.then(() => undefined, () => undefined);
  // eslint-disable-next-line functional/immutable-data -- retain each checkout's active preparation
  preparations.set(key, settled);
  void settled.then(() => {
    // eslint-disable-next-line functional/immutable-data -- remove the idle checkout only after its final request
    if (preparations.get(key) === settled) preparations.delete(key);
  });
  return result;
};

const hook = async (s: Settings, name: string, request: IncomingMessage, response: ServerResponse) => {
  const raw = await body(request);
  const app = registered(s.platformDir, name);
  if (!app.ok) {
    // Registration errors can contain file contents and must not be disclosed
    // on this public endpoint, which is reached before signature validation.
    send(response, 404, "not found\n");
    return;
  }
  const repo = forgeRepo(app.value.repo);
  if (raw === undefined || repo === undefined || !signed(repo, s.webhookSecret(), raw, request.headers)) {
    send(response, 401, "bad signature\n");
    return;
  }
  const ref = pushedRef(raw);
  if (ref !== `refs/heads/${app.value.ref}`) {
    send(response, 202, `ignored: ${ref ?? "not a push"} (deploys follow ${app.value.ref})\n`);
    return;
  }
  const forwarded = await fetch(`${s.deployer}/push/${app.value.name}`, { method: "POST" }).catch(() => undefined);
  send(response, forwarded?.ok === true ? 202 : 502, forwarded?.ok === true ? "queued\n" : "the deployer did not answer\n");
};

/** The deployer's view of the server, for a monitor that shows the health token; Traefik routes /health past the login. */
const health = async (s: Settings, request: IncomingMessage, response: ServerResponse) => {
  const given = /^Bearer (.+)$/.exec(header(request.headers, "authorization") ?? "")?.[1];
  if (!secretMatches(s.healthToken(), given)) {
    send(response, 404, "not found\n");
    return;
  }
  const answer = await fetch(`${s.deployer}/health`).catch(() => undefined);
  if (answer === undefined) send(response, 503, JSON.stringify({ healthy: false, problems: ["the deployer did not answer"], warnings: [] }), "application/json");
  else send(response, answer.status, await answer.text(), "application/json");
};

const pages = (s: Settings, path: string, response: ServerResponse) => {
  const [, runs, who, id] = path.split("/");
  if (path === "/") {
    send(response, 200, page(join(s.platformDir, "runs")), "text/html; charset=utf-8");
    return;
  }
  const minted = owner(who ?? "");
  const run = runId(id ?? "");
  if (runs === "runs" && minted.ok && run.ok) {
    send(response, 200, runPage(join(s.platformDir, "runs"), minted.value, run.value), "text/html; charset=utf-8");
    return;
  }
  send(response, 404, "not found\n");
};

const selectedRegistration = async (s: Settings, name: unknown, identity: unknown) => {
  if (typeof name !== "string") return err("invalid app name");
  if (identity === undefined) {
    const legacy = registered(s.platformDir, name);
    return legacy.ok ? ok(Object.freeze({ app: legacy.value, metadata: undefined })) : legacy;
  }
  const parsed = parseRegistrationGeneration(identity);
  if (!parsed.ok || parsed.value.app !== name || s.registrations === undefined) return err("registration snapshot is unavailable");
  return readPublicRegistrationGeneration(s.registrations, parsed.value);
};

const internal = async (s: Settings, path: string, request: IncomingMessage, response: ServerResponse) => {
  const input = await json(request);
  if (typeof input !== "object" || input === null) {
    send(response, 400, "bad request\n");
    return;
  }
  const selected = await selectedRegistration(s, field(input, "app"), field(input, "registration"));
  if (!selected.ok) {
    send(response, 404, "registration is unavailable\n");
    return;
  }
  const app = selected.value.app;
  if (path === "/resolve") {
    const ref = field(input, "ref");
    const resolved = await resolveRef(app, typeof ref === "string" ? ref : app.ref, s.gitToken());
    send(response, resolved.ok ? 200 : 422, JSON.stringify(resolved.ok ? { sha: resolved.value } : { error: resolved.error }), "application/json");
    return;
  }
  const commit = sha(String(field(input, "sha")));
  if (path !== "/prepare" || !commit.ok) {
    send(response, 404, "not found\n");
    return;
  }
  // One JSON object per line: {log} as the build goes, then {bundle} or {error}.
  response.writeHead(200, { "Content-Type": "application/x-ndjson" });
  const prepared = await prepare(app, commit.value, s, (text) => response.write(`${JSON.stringify({ log: text })}\n`), selected.value.metadata);
  response.end(`${JSON.stringify(prepared.ok ? { bundle: prepared.value } : { error: prepared.error })}\n`);
};

const failing = (handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void) => (request: IncomingMessage, response: ServerResponse) => {
  Promise.resolve(handler(request, response)).catch((error: unknown) => {
    console.error(error);
    if (!response.headersSent) send(response, 500, "internal error\n");
    else response.end();
  });
};

const publicHandler = (s: Settings) => failing(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://builder").pathname;
  const hooked = /^\/hook\/([^/]+)\/?$/.exec(path);
  if (request.method === "POST" && hooked?.[1] !== undefined) {
    if (s.webhooks) await hook(s, hooked[1], request, response);
    else send(response, 404, "this server takes no webhooks: it polls (webhooks: false)\n");
  }
  else if (request.method === "GET" && path === "/health") await health(s, request, response);
  else if (request.method === "GET") pages(s, path, response);
  else send(response, 405, "method not allowed\n");
});

/** The public HTTP surface, also usable with a caller-provided HTTP server. */
export const builderPublicHandler = (env: NodeJS.ProcessEnv) => publicHandler(settings(env));

export const builderInternalHandler = (env: NodeJS.ProcessEnv) => failing(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://builder").pathname;
  if (request.method === "POST") await internal(settings(env), path, request, response);
  else send(response, 405, "method not allowed\n");
});

export const serveBuilder = (env: NodeJS.ProcessEnv) => {
  const s = settings(env);
  createServer(publicHandler(s)).listen(8080);
  createServer(builderInternalHandler(env)).listen(8081);
  console.log("builder: :8080 hooks and pages, :8081 resolve and prepare");
};
