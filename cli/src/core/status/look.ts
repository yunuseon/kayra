import { host, kayraVersion, sshDefaultPort, within, type KayraVersion } from "../fleet/brand.ts";
import type { Fleet, Server } from "../fleet/model.ts";
import { isMachine, type Look, type Machine, type Pending, type Reach, type Running, type Waiting, type Watched } from "./model.ts";
import type { Base, History, Network, Tofu } from "./ports.ts";
import { map, type Result } from "../../lib/result.ts";
import { waitingOf } from "./waiting.ts";
import { typed } from "../../lib/typed.ts";

/** The inventory names the address: hand-written at home, written by provision elsewhere. */
export const listed = (server: Server) =>
  server.inventory === undefined
    ? undefined
    : typed<Machine | undefined>({ kind: "found", address: server.inventory.host, from: "inventory" });

const provisioned = async (server: Server, tofu: Tofu) => {
  const dir = within(server.dir, "terraform");
  const state = await tofu.state(dir);
  if (!state.ok) return typed<Machine>({ kind: "unreadable", reason: state.error });
  if (state.value.length === 0) return typed<Machine>({ kind: "not-provisioned" });
  if (!state.value.some(isMachine)) return typed<Machine>({ kind: "no-machine" });
  const output = await tofu.output(dir, "server_ip");
  const address = output === undefined ? undefined : host(output);
  return typed<Machine>({ kind: "found", address: address?.ok === true ? address.value : undefined, from: "opentofu" });
};

export const sshPort = (server: Server) => server.inventory?.port ?? sshDefaultPort;

export const authUrl = (server: Server) => `https://auth.${server.domain}/`;

const pending: Pending = { kind: "pending" };

const skipped: Reach = { kind: "skipped" };

const notAsked = { kind: "skipped" } as const satisfies Running & Waiting;

/** What the server's version file holds, as a version: none where setup never recorded one. */
const running = (read: Result<string, string>) => {
  if (!read.ok) return typed<Running>({ kind: "unreadable", reason: read.error });
  const text = read.value.trim();
  if (text === "") return typed<Running>({ kind: "unrecorded" });
  const version = kayraVersion(text);
  return version.ok ? typed<Running>({ kind: "recorded", version: version.value }) : typed<Running>({ kind: "unreadable", reason: version.error });
};

type Records = { readonly version: string; readonly setup: string; readonly apps: string };

/** What kayra recorded on the server, once SSH answered: its files, in one login, as the inventory says; undefined where nothing was asked. */
const recorded = async (server: Server, network: Network, ssh: Reach) =>
  ssh.kind === "open" && server.inventory !== undefined
    ? map(
        await network.read(server.inventory, [server.versionFile, server.commitFiles.setup, server.commitFiles.apps]),
        ([version = "", setup = "", apps = ""]) => typed<Records>({ version, setup, apps }),
      )
    : undefined;

const at =
  (index: number, change: Partial<Look>) =>
  (looks: readonly Look[]) =>
    typed<readonly Look[]>(looks.map((look, each) => (each === index ? { ...look, ...change } : look)));

/** The fleet's history, and what servers are compared with: asked of origin once for all of them. */
type Compared = { readonly history: History; readonly base: Promise<Base> };

/** What the network answers: SSH, then kayra's records once SSH is open; on a platform server, Authelia's health. */
const probes = (server: Server, index: number, machine: Promise<Machine>, network: Network, { history, base }: Compared) => {
  const ssh = machine.then((found) =>
    found.kind === "found" && found.address !== undefined ? network.connect(found.address, sshPort(server)) : skipped,
  );
  const records = ssh.then((answer) => recorded(server, network, answer));
  return typed<Watched["updates"]>([
    ssh.then((answer) => at(index, { ssh: answer })),
    records.then((read) => at(index, { kayra: read === undefined ? notAsked : running(map(read, ({ version }) => version)) })),
    records.then(async (read) => at(index, { waiting: read === undefined ? notAsked : await waitingOf(server, read, history, base) })),
    ...(server.kind === "platform" ? [network.get(`${authUrl(server)}api/health`).then((answer) => at(index, { https: answer }))] : []),
  ]);
};

/**
 * Every server as far as the fleet's files tell, and the answers still to
 * come, each an update to it: OpenTofu's state where no inventory names the
 * address, then a TCP connect to SSH and, once it is open, what its setup
 * recorded, over SSH, and the merged changes since; on platform servers HTTPS on auth.<domain>
 * (Authelia's health), all at once. Without a network (--offline), only
 * OpenTofu.
 */
export const look = (fleet: Fleet, pin: KayraVersion, tofu: Tofu, network: Network | undefined, history: History) => {
  const compared = network === undefined ? undefined : typed<Compared>({ history, base: history.base() });
  return fleet.servers.reduce<Watched>(
    (so, server, index) => {
      const known = listed(server);
      const machine = known === undefined ? provisioned(server, tofu) : Promise.resolve(known);
      const platform = server.kind === "platform";
      const updates = [
        ...(known === undefined ? [machine.then((answer) => at(index, { machine: answer }))] : []),
        ...(network === undefined || compared === undefined ? [] : probes(server, index, machine, network, compared)),
      ];
      const first: Look = {
        server,
        machine: known ?? pending,
        ssh: network === undefined ? skipped : pending,
        https: platform ? (network === undefined ? skipped : pending) : undefined,
        kayra: network === undefined ? notAsked : pending,
        waiting: network === undefined ? notAsked : pending,
        pin,
      };
      return { initial: [...so.initial, first], updates: [...so.updates, ...updates] } as const;
    },
    { initial: [], updates: [] },
  );
};
