import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { filesIn, foldersIn, textAt, textsUnder } from "../adapters/fs.ts";
import { fleetRoot, serverDir, serverName, within, type AbsolutePath, type FleetRoot } from "./brand.ts";
import { parseServer } from "./parse.ts";
import { fields } from "../../lib/yaml.ts";
import { all, attempt, err, flatMap, map, ok } from "../../lib/result.ts";
import { defaultsSchema } from "./settings.ts";
import { typed } from "../../lib/typed.ts";
import { checkSettings, knownSettings } from "./shape.ts";

/** The fleet is the nearest directory, from `from` upwards, with a servers/defaults.yml. */
export const findFleetRoot = (from: AbsolutePath) => {
  const upwards = Array.from({ length: from.split(sep).length }, (_, up) => within(from, ...Array.from({ length: up }, () => "..")));
  const found = upwards.find((dir) => existsSync(join(dir, "servers", "defaults.yml")));
  return found === undefined ? err("no fleet here: no servers/defaults.yml in this directory or above it (kayra init starts one)") : ok(fleetRoot(found));
};

type Role = { readonly name: string; readonly text: string };

const mentions = (text: string, name: string) => text.split(/[^\w-]+/).includes(name);

/** The roles a playbook names, and those they name in turn: once per role is enough to follow any chain. */
export const rolesUsed = (setup: string, roles: readonly Role[]) =>
  Object.freeze(
    roles
      .reduce<readonly Role[]>((used) => Object.freeze(roles.filter((role) => [setup, ...used.map(({ text }) => text)].some((text) => mentions(text, role.name)))), [])
      .map(({ name }) => name),
  );

/** Every file of a server, read once: what every command, and validate, works from. */
const readServer = (root: FleetRoot, roles: readonly Role[], entry: string) => {
  const name = serverName(entry);
  if (!name.ok) return err(`servers/${entry}: ${name.error}`);
  const dir = serverDir(root, name.value);
  const setup = textAt(join(dir, "setup.yml"));
  const server = parseServer({
    name: name.value,
    dir,
    descriptor: textAt(join(dir, "server.yml")) ?? "",
    vars: textAt(join(dir, "vars.yml")),
    secrets: textAt(join(dir, "secrets.yml")),
    inventory: textAt(join(dir, "inventory.ini")),
    setup: setup === undefined ? undefined : [setup, ...roles.map(({ text }) => text)].join("\n"),
    roles: setup === undefined ? [] : rolesUsed(setup, roles),
    hasTerraform: existsSync(join(dir, "terraform")),
    appValues: filesIn(join(dir, "apps"), ".yml").map((file) => ({ file, text: textAt(join(dir, "apps", file)) ?? "" } as const)),
  });
  return server.ok ? server : err(`servers/${entry}/server.yml: ${server.error}`);
};

/** servers/defaults.yml: settings shared by every server, any kind's. */
const checkDefaults = (root: FleetRoot) => {
  const values = fields(textAt(join(root, "servers", "defaults.yml")) ?? "");
  if (!values.ok) return err(`servers/defaults.yml ${values.error}`);
  return map(checkSettings("servers/defaults.yml", values.value, defaultsSchema, knownSettings(undefined)), () => true);
};

const fleetOf = (root: FleetRoot) => {
  const roles = foldersIn(join(root, "roles")).map((name) => typed<Role>({ name, text: textsUnder(join(root, "roles", name)).join("\n") }));
  return map(
    all(
      foldersIn(join(root, "servers"))
        .filter((entry) => existsSync(join(root, "servers", entry, "server.yml")))
        .map((entry) => readServer(root, roles, entry)),
    ),
    (servers) => ({ root, servers } as const),
  );
};

export const loadFleet = (root: FleetRoot) =>
  attempt(() => flatMap(checkDefaults(root), () => fleetOf(root)), (why) => `the fleet could not be read: ${why}`);
