import type { AgeKeyFile, AbsolutePath, AppName, Domain, FleetRoot, Host, KeyFile, Port, RemotePath, RepoPath, RepoUrl, ServerDir, ServerName, SshUser } from "./brand.ts";
import type { ServerKind } from "./settings.ts";

export const serverTargets = ["multipass", "hetzner", "home"] as const;

export type ServerTarget = (typeof serverTargets)[number];

/** secrets.yml: SOPS-encrypted (required outside multipass), opened with age_key_file or SOPS's own default identity. */
export type Secrets = { readonly file: AbsolutePath; readonly encrypted: boolean; readonly key: AgeKeyFile | undefined };

export type App = {
  readonly name: AppName;
  readonly repo: RepoUrl;
  /** Where in its repository the app lives. */
  readonly path: RepoPath;
  /** The server.yml entry as written: the app playbook takes it whole. */
  readonly entry: Readonly<Record<string, unknown>>;
};

/** How to reach a server, as its inventory.ini says. */
export type Inventory = { readonly host: Host | undefined; readonly port: Port; readonly user: SshUser | undefined; readonly key: KeyFile | undefined };

export type Server = {
  readonly name: ServerName;
  readonly dir: ServerDir;
  readonly kind: ServerKind;
  readonly target: ServerTarget;
  readonly domain: Domain;
  readonly secrets: Secrets;
  readonly apps: readonly App[];
  /** It has a terraform/ next to it, so OpenTofu provisions something. */
  readonly hasTerraform: boolean;
  /** target home: its vars.yml describes a VM image to build. */
  readonly buildsVm: boolean;
  /** Its certificates come by DNS-01 (acme_dns in vars.yml), not from mkcert. */
  readonly usesAcmeDns: boolean;
  readonly inventory: Inventory | undefined;
  /** vars.yml's restic_backup.dir, where the backup stack runs. */
  readonly backupDir: RemotePath | undefined;
  /** restic_backup.app_databases is set: the databases its apps declare are backed up. */
  readonly backsUpDatabases: boolean;
  /** Where kayra keeps its own file on the server, the version that set it up. */
  readonly kayraDir: RemotePath;
  readonly versionFile: RemotePath;
  /** The fleet's commit its last setup ran from, and its last apps run. */
  readonly commitFiles: { readonly setup: RemotePath; readonly apps: RemotePath };
  /** It has a setup.yml: the server's own playbook, run after its kind's. */
  readonly hasSetup: boolean;
  /** The fleet's roles (folders of roles/) its setup.yml uses, by name or through another. */
  readonly roles: readonly string[];
  /** vars.yml, parsed. */
  readonly vars: Readonly<Record<string, unknown>>;
  /** The files as they were read when the fleet loaded: what validate looks at beyond the schemas. */
  readonly files: {
    readonly vars: string;
    readonly secrets: string;
    /** setup.yml and the fleet's roles as one text, to see which keys they use; undefined without a setup.yml. */
    readonly setup: string | undefined;
    readonly appValues: ServerFiles["appValues"];
  };
};

export type Fleet = {
  readonly root: FleetRoot;
  readonly servers: readonly Server[];
};

/** A server's files as text, read by the shell; undefined where a file is missing. */
export type ServerFiles = {
  readonly name: ServerName;
  readonly dir: ServerDir;
  readonly descriptor: string;
  readonly vars: string | undefined;
  readonly secrets: string | undefined;
  readonly inventory: string | undefined;
  /** setup.yml and the fleet's roles (roles/) as one text; undefined without a setup.yml. */
  readonly setup: string | undefined;
  /** The fleet's roles its setup.yml uses. */
  readonly roles: readonly string[];
  readonly hasTerraform: boolean;
  /** apps/: each app's config, `<app>.yml`, by file name (its secrets are in secrets.yml). */
  readonly appValues: readonly { readonly file: string; readonly text: string }[];
};
