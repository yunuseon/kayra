import { createHash } from "node:crypto";
import type { Server } from "../fleet/model.ts";
import { mapping } from "../../lib/yaml.ts";
import { typed } from "../../lib/typed.ts";

/** A public key's fingerprint, as ssh-keygen -l prints it, from its base64 part. */
const fingerprintOf = (blob: string) => `SHA256:${createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "")}`;

/** One of the fleet's operators with one of their keys. */
export type Operator = { readonly name: string; readonly fingerprint: string };

/** The setting `operators`; undefined where nothing sets it, and the keys are nobody's business. */
export const operatorsIn = (value: unknown) => {
  const named = mapping(value);
  return named === undefined
    ? undefined
    : typed<readonly Operator[]>(
        Object.entries(named).flatMap(([name, keys]) =>
          typed<readonly Operator[]>((Array.isArray(keys) ? keys : [keys]).filter((key) => typeof key === "string").map((key) => ({ name, fingerprint: fingerprintOf(key.split(/\s+/)[1] ?? "") } as const)))),
      );
};

/** A key that opens an account on a server. `name`: the operator it belongs to, where the fleet lists them. */
export type Key = { readonly account: string; readonly fingerprint: string; readonly comment: string; readonly name: string | undefined };

export type Ssh =
  | { readonly kind: "unread"; readonly reason: string }
  | {
      readonly kind: "read";
      readonly keys: readonly Key[];
      /** What else lets someone in: a password, a certificate, keys from another place. */
      readonly others: readonly string[];
      /** False where the login may not read other accounts' keys (no passwordless sudo): only its own were. */
      readonly everyAccount: boolean;
    };

export type Access = {
  readonly server: Server;
  readonly ssh: Ssh;
  /** The fleet lists this server's operators, so a key of nobody's is one too many. */
  readonly listed: boolean;
  /** The age keys secrets.yml opens with, and those of them .sops.yaml does not name; undefined where it is not encrypted. */
  readonly secrets: { readonly keys: readonly string[]; readonly unnamed: readonly string[] } | undefined;
  /** Who signs in to the platform's pages. */
  readonly staff: readonly string[];
};

/** Prints `sshd <option> <value>` for what sshd runs with, `key <account> <line>` for every key, and `every` if it could read all accounts. */
export const probe = [
  'if sudo -n true 2>/dev/null; then as="sudo -n"; echo every; else as=""; fi',
  `$as sshd -T 2>/dev/null </dev/null | grep -E '^(permitrootlogin|passwordauthentication|authorizedkeysfile|authorizedkeyscommand|trustedusercakeys) ' | sed 's/^/sshd /'`,
  "getent passwd | while IFS=: read -r account _ _ _ _ home shell; do",
  '  case "$shell" in */nologin|*/false) continue ;; esac',
  "  for file in authorized_keys authorized_keys2; do",
  '    $as cat "$home/.ssh/$file" 2>/dev/null </dev/null | sed "s/^/key $account /"; echo',
  "  done",
  "done",
].join("\n");

const keyLine = /(?:^|\s)(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-\S+|sk-\S+)\s+(AAAA[A-Za-z0-9+/=]+)\s*(.*)$/;

const defaultKeyFiles = ["", ".ssh/authorized_keys", ".ssh/authorized_keys .ssh/authorized_keys2"];

/** Multipass's own way into the VMs it runs on this computer. */
const multipassAccount = "ubuntu";

/** What the probe printed, each key with its operator. */
export const sshFrom = (server: Server, output: string, operators: readonly Operator[]) => {
  const lines = output.split("\n");
  const sshd = (option: string) => lines.find((line) => line.startsWith(`sshd ${option} `))?.slice(`sshd ${option} `.length).trim() ?? "";
  const rootLogsIn = sshd("permitrootlogin") !== "no";
  const keys = lines.flatMap((line) => {
    const [, account, rest = ""] = /^key (\S+) (.*)$/.exec(line) ?? [];
    const [, blob, comment = ""] = rest.startsWith("#") ? [] : (keyLine.exec(rest) ?? []);
    if (account === undefined || blob === undefined || (account === "root" && !rootLogsIn)) return typed<readonly Key[]>([]);
    const fingerprint = fingerprintOf(blob);
    const own = server.target === "multipass" && account === multipassAccount ? "Multipass" : undefined;
    return typed<readonly Key[]>([{ account, fingerprint, comment, name: operators.find((each) => each.fingerprint === fingerprint)?.name ?? own }]);
  });
  const given = (option: string) => !["", "none"].includes(sshd(option));
  return typed<Ssh>({
    kind: "read",
    keys,
    everyAccount: lines.includes("every"),
    others: [
      ...(sshd("passwordauthentication") === "yes" ? ["a password"] : []),
      ...(given("trustedusercakeys") ? [`a certificate signed by ${sshd("trustedusercakeys")}`] : []),
      ...(given("authorizedkeyscommand") ? [`keys from ${sshd("authorizedkeyscommand")}`] : []),
      ...(defaultKeyFiles.includes(sshd("authorizedkeysfile")) ? [] : [`keys in ${sshd("authorizedkeysfile")}`]),
    ],
  });
};

/** The keys of nobody the fleet lists; none is, where it lists nobody. */
export const strangers = ({ ssh, listed }: Access) => (listed && ssh.kind === "read" ? typed<readonly Key[]>(ssh.keys.filter(({ name }) => name === undefined)) : typed<readonly Key[]>([]));

/** listed: everyone who gets in is listed. extra: someone is not. unknown: not listed, or not all of it could be read. */
export const accessKinds = ["listed", "extra", "unknown"] as const;

export const kindOf = (access: Access) => {
  if (strangers(access).length > 0 || (access.secrets?.unnamed.length ?? 0) > 0 || (access.listed && access.ssh.kind === "read" && access.ssh.others.length > 0)) return "extra" as const;
  return access.listed && access.ssh.kind === "read" && access.ssh.everyAccount ? ("listed" as const) : ("unknown" as const);
};

/** Nobody but those the fleet names gets in, on every server asked, and all of it was read. */
export const onlyListed = (all: readonly Access[]) => all.every((each) => kindOf(each) === "listed");
