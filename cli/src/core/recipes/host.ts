import { basename } from "node:path";
import { within } from "../fleet/brand.ts";
import type { Server } from "../fleet/model.ts";
import { partOf, run, type Arg, type Plan, type Step } from "../plan/model.ts";
import { err, flatMap, map, ok } from "../../lib/result.ts";
import { ansibleEnv, ansiblePath, appSubdomains, certs, collections, fleetCommit, fleetEnv, fromMain, inInventory, inventory, latestState, monitorEndpoints, needing, reachable, script, sequence, terraform, withSecrets, withVariables, type Engine } from "./steps.ts";
import { apps } from "./apps.ts";
import { hostSecretsIn, missingSecrets, secretsShape } from "../fleet/secrets.ts";
import { typed } from "../../lib/typed.ts";

export const provision = (engine: Engine, server: Server) =>
  ok<Plan>(
    partOf("provision", [
      fromMain(engine, server),
      ...(server.buildsVm ? [run("VM image and seed ISO", ["bash", script(engine, "home-image.sh"), server.name], fleetEnv(engine))] : []),
      ...(server.hasTerraform
        ? [
            latestState(engine, server),
            withVariables(run("OpenTofu init", ["tofu", terraform(server), "init", "-input=false"]), server),
            withVariables(run("OpenTofu apply", ["tofu", terraform(server), "apply", "-auto-approve"]), server),
          ]
        : []),
    ]),
  );

/** Where a playbook's roles come from: kayra's alone, or the fleet's first and then kayra's. */
type Roles = "kayra" | "fleet";

/** One of a server's playbooks, as setup runs it; plan adds check mode. */
const playbook = (engine: Engine, server: Server, file: string, roles: Roles, extra: readonly Arg[]) =>
  withSecrets(run(
    `Host layer · ${basename(file)}${extra.includes("--check") ? ", check mode" : ""}`,
    [
      "ansible-playbook",
      "-i",
      inventory(server),
      file,
      "-e",
      `server=${server.name}`,
      "-e",
      `server_dir=${server.dir}`,
      "-e",
      `domain=${server.domain}`,
      "-e",
      `target=${server.target}`,
      ...extra,
    ],
    ansibleEnv(engine, roles === "kayra" ? {} : { ANSIBLE_ROLES_PATH: `${within(engine.fleet, "roles")}:${ansiblePath(engine, "roles")}` }),
  ), server);

/**
 * A server's playbooks in order: its kind's, its own setup.yml, then kayra's
 * finish.yml (the backup, which needs the networks of what setup.yml runs,
 * the monitor, and the record of which kayra ran). Apart, so that a role of
 * the fleet's never stands in for kayra's own in a play of kayra's.
 */
const hostPlaybooks = (engine: Engine, server: Server, extra: readonly Arg[], record: readonly Arg[] = []) =>
  Object.freeze([
    ...(server.kind === "custom" ? [] : [playbook(engine, server, ansiblePath(engine, "playbooks", `${server.kind}.yml`), "kayra", extra)]),
    ...(server.hasSetup ? [playbook(engine, server, within(server.dir, "setup.yml"), "fleet", extra)] : []),
    playbook(engine, server, ansiblePath(engine, "playbooks", "finish.yml"), "kayra", [
      "-e",
      `server_kind=${server.kind}`,
      "-e",
      `kayra_version=${engine.version}`,
      "-e",
      `kayra_dir=${server.kayraDir}`,
      ...(server.vars["monitor"] === undefined ? [] : ["-e", monitorEndpoints(engine, server)]),
      ...record,
      ...extra,
    ]),
  ]);

/** A server without the secrets its login needs is refused here: set up, it would run with a login that never starts. */
const withLogin = (server: Server) =>
  flatMap(secretsShape(server.files.secrets), (secrets) => {
    const missing = missingSecrets(server.kind, hostSecretsIn(secrets));
    return missing.length === 0 ? ok(server) : err(`servers/${server.name}/secrets.yml: no ${missing.join(", ")}: the platform's login does not start without ${missing.length === 1 ? "it" : "them"} (kayra validate ${server.name} says what each is)`);
  });

/** The host layer: the server's playbooks. */
export const setup = (engine: Engine, server: Server) =>
  map(withLogin(server), () => typed<Plan>(
    partOf("setup", [
      fromMain(engine, server),
      // mkcert where Let's Encrypt cannot reach: test VMs, and home servers without DNS-01.
      ...(server.kind === "platform" && server.target !== "hetzner" && !server.usesAcmeDns
        ? [certs(engine, server.domain, [appSubdomains(engine, server)])]
        : []),
      inInventory(server),
      ...reachable(engine, server),
      collections(engine, {}),
      ...hostPlaybooks(engine, server, [], ["-e", fleetCommit(engine)]),
    ]),
  ));

/**
 * What provision and setup would change, changing nothing: OpenTofu's plan and
 * the playbooks in check mode, with diffs (files holding secrets say only that
 * they would change). From any checkout: it previews a branch against a server.
 */
export const preview = (engine: Engine, server: Server) =>
  map(withLogin(server), () => typed<Plan>([
    ...reachable(engine, server),
    ...(server.hasTerraform
      ? [
          latestState(engine, server),
          withVariables(run("OpenTofu init", ["tofu", terraform(server), "init", "-input=false"]), server),
          withVariables(run("OpenTofu plan", ["tofu", terraform(server), "plan", "-input=false", "-lock=false"]), server),
        ]
      : []),
    ...(server.inventory === undefined
      ? [typed<Step>({ kind: "note", text: `${server.name} is not provisioned yet (no inventory.ini): there is no host to preview kayra setup on.` })]
      : [
          inInventory(server),
          collections(engine, {}),
          ...hostPlaybooks(engine, server, ["--check", "--diff"]),
          typed<Step>({ kind: "note", text: `kayra plan changed nothing on ${server.name}: the changed tasks above are what kayra setup would do.` }),
        ]),
  ]));

/** What must hold before a comparison: the server answers and is provisioned, and this checkout has its newest state. */
export const beforeComparison = (engine: Engine, server: Server) =>
  flatMap(withLogin(server), () =>
    server.inventory === undefined
      ? err(`not provisioned yet (no inventory.ini): kayra provision ${server.name}`)
      : ok<Plan>([...reachable(engine, server), ...(server.hasTerraform ? [latestState(engine, server)] : []), inInventory(server), collections(engine, {})]));

/** The preview for a program to read: OpenTofu's plan as JSON, the playbooks in check mode. */
export const comparison = (engine: Engine, server: Server) =>
  typed<Plan>([
    ...(server.hasTerraform
      ? [
          withVariables(run("OpenTofu init", ["tofu", terraform(server), "init", "-input=false"]), server),
          withVariables(run("OpenTofu plan", ["tofu", terraform(server), "plan", "-input=false", "-lock=false", "-json"]), server),
        ]
      : []),
    ...hostPlaybooks(engine, server, ["--check", "--diff"]),
  ]);

export const hosts = (engine: Engine, server: Server) =>
  ok<Plan>(
    partOf(
      "hosts",
      server.target === "multipass"
        ? [
            withVariables(needing(run("/etc/hosts", [
              "bash",
              script(engine, "setup-hosts.sh"),
              server.domain,
              { kind: "substitution", argv: ["tofu", terraform(server), "output", "-raw", "server_ip"], words: "one" },
              appSubdomains(engine, server),
            ]), [{ kind: "sudo" }]), server)
          ]
        : [{ kind: "note", text: `hosts: ${server.target} uses real DNS, nothing to do.` }],
    ),
  );

/**
 * Whether a platform server works as its users see it (scripts/local/verify.sh),
 * and runs the kayra this is; other kinds have nothing to check yet.
 */
const verifyStep = (engine: Engine, server: Server) => typed<Step>({
  ...run("Verify", ["bash", script(engine, "verify.sh"), server.name], { ...fleetEnv(engine), KAYRA_VERSION: engine.version }),
  part: "verify",
});

export const verify = (engine: Engine, server: Server) =>
  server.kind === "platform"
    ? ok<Plan>([verifyStep(engine, server)])
    : err(`'${server.name}' is of kind ${server.kind}: kayra verify checks platform servers only.`);

/** Host setup, then the apps; a platform server is verified at the end, so a deploy that leaves it broken fails. */
export const deploy = (engine: Engine, server: Server) =>
  map(sequence([setup(engine, server), apps(engine, server)]), (plan) =>
    server.kind === "platform" ? typed<Plan>([...plan, verifyStep(engine, server)]) : plan,
  );

export const up = (engine: Engine, server: Server) =>
  sequence([provision(engine, server), deploy(engine, server), hosts(engine, server)]);

export const down = (engine: Engine, server: Server) =>
  server.hasTerraform
    ? ok<Plan>([
        latestState(engine, server),
        ...(server.target === "hetzner"
          ? [
              {
                kind: "confirm",
                warning: `This destroys the Hetzner server '${server.name}' (${server.domain}) and everything on it.`,
                expect: server.name,
              } satisfies Step,
            ]
          : []),
        withVariables(run("OpenTofu destroy", ["tofu", terraform(server), "destroy", "-auto-approve"]), server),
      ])
    : err(`${server.name} has no terraform/: nothing here creates it, so nothing destroys it`);

/** Once, for a server we did not create: the deploy user, added as root. */
export const adopt = (engine: Engine, server: Server) =>
  ok<Plan>([
    fromMain(engine, server),
    inInventory(server),
    collections(engine, {}),
    run(
      "Deploy user, added as root",
      ["ansible-playbook", "-i", inventory(server), ansiblePath(engine, "playbooks", "adopt.yml")],
      ansibleEnv(engine, {}),
    ),
  ]);
