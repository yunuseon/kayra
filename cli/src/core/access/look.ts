import { join } from "node:path";
import { textAt } from "../adapters/fs.ts";
import type { FleetRoot } from "../fleet/brand.ts";
import type { Server } from "../fleet/model.ts";
import { secretsShape } from "../fleet/secrets.ts";
import type { Network } from "../status/ports.ts";
import { recipientsOf } from "../validation/facts.ts";
import { fields, mapping } from "../../lib/yaml.ts";
import { typed } from "../../lib/typed.ts";
import { operatorsIn, probe, sshFrom, type Access, type Operator, type Ssh } from "./model.ts";

/** vars.yml's operators, else those of servers/defaults.yml, as Ansible reads them. */
const operatorsOf = (root: FleetRoot, server: Server) => {
  const defaults = fields(textAt(join(root, "servers", "defaults.yml")) ?? "");
  return operatorsIn(server.vars["operators"] ?? (defaults.ok ? defaults.value["operators"] : undefined));
};

const sshOf = async (server: Server, network: Network, operators: readonly Operator[]) => {
  if (server.inventory === undefined) return typed<Ssh>({ kind: "unread", reason: `not provisioned here (no inventory.ini): kayra provision ${server.name}` });
  const printed = await network.run(server.inventory, probe);
  return printed.ok ? sshFrom(server, printed.value, operators) : typed<Ssh>({ kind: "unread", reason: printed.error });
};

/** Who gets in to each server: asked of the server over SSH, and read from the fleet without a secret's key. */
export const access = async (root: FleetRoot, servers: readonly Server[], network: Network) =>
  typed<readonly Access[]>(
    await Promise.all(
      servers.map(async (server) => {
        const operators = operatorsOf(root, server);
        const recipients = recipientsOf(root, server, server.files.secrets);
        const shape = secretsShape(server.files.secrets);
        return typed<Access>({
          server,
          listed: operators !== undefined,
          ssh: await sshOf(server, network, operators ?? []),
          secrets: recipients === undefined ? undefined : { keys: recipients.actual, unnamed: recipients.actual.filter((each) => recipients.wanted?.includes(each) !== true) },
          staff: server.kind === "platform" && shape.ok ? Object.keys(mapping(shape.value["authelia_users"]) ?? {}) : [],
        });
      }),
    ),
  );
