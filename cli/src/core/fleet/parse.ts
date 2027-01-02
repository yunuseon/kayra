import type { z } from "zod";
import { absolutePath, ageKeyFile, host, sshDefaultPort, keyFile, port, remotePath, sshUser, within } from "./brand.ts";
import { err, map, ok, type Result } from "../../lib/result.ts";
import { serverSchema } from "./settings.ts";
import { checkVars } from "./shape.ts";
import type { App, Inventory, Server, ServerFiles } from "./model.ts";
import { isEncrypted } from "./secrets.ts";
import { typed } from "../../lib/typed.ts";
import { fields, mapping, type Fields } from "../../lib/yaml.ts";

const ageKey = (descriptor: z.output<typeof serverSchema>) =>
  descriptor.age_key_file === undefined ? ok(undefined) : map(absolutePath(descriptor.age_key_file), ageKeyFile);

/** What Zod's expected types are called in a fleet's YAML. */
const expected: Readonly<Record<string, string>> = { string: "a string", boolean: "true or false", array: "a list", object: "a mapping" };

/** What the file says at a path Zod reports: Zod's issues leave the input out. */
const written = (value: unknown, path: readonly PropertyKey[]): unknown => {
  // Recursive: a path one key at a time.
  const [key, ...rest] = path;
  if (key === undefined) return value;
  const next: unknown = Array.isArray(value) && typeof key === "number" ? value[key] : mapping(value)?.[String(key)];
  return written(next, rest);
};

/**
 * The first thing wrong with server.yml, said as the operator wrote it: an
 * app by its name, a missing key as required. The schema's own messages are
 * whole sentences already.
 */
const serverProblem = (error: z.ZodError, descriptor: Fields) => {
  const issue = error.issues.at(0);
  if (issue === undefined) return "server.yml is invalid";
  const [first, index] = issue.path;
  const name = index === undefined ? undefined : written(descriptor, ["apps", index, "name"]);
  const app = first === "apps" && typeof index === "number" ? `app ${typeof name === "string" ? name : `#${String(index + 1)}`}: ` : "";
  const key = String(issue.path.at(-1) ?? "");
  if (issue.code === "unrecognized_keys") {
    const where = issue.path.length === 0 ? "" : ` (in ${issue.path.join(".")})`;
    return `server.yml: '${issue.keys.at(0) ?? ""}' is not a key it knows${where}`;
  }
  if (issue.code === "invalid_type")
    return `${app}${key} ${written(descriptor, issue.path) === undefined ? "is required" : `must be ${expected[issue.expected] ?? issue.expected}`}`;
  return `${app}${issue.message}`;
};

const inventoryField = (inventory: string, key: string) =>
  new RegExp(`${key}=([^ \\n]*)`).exec(inventory)?.[1] ?? "";

/** A field the inventory may leave out: undefined where it does. */
const optional = <T>(value: string, mint: (value: string) => Result<T, string>) =>
  value === "" ? ok<T | undefined>(undefined) : mint(value);

const inventoryOf = (text: string) => {
  const fields = [
    optional(inventoryField(text, "ansible_host"), host),
    port(inventoryField(text, "ansible_port") || sshDefaultPort),
    optional(inventoryField(text, "ansible_user"), sshUser),
    optional(inventoryField(text, "ansible_ssh_private_key_file"), keyFile),
  ] as const;
  const [address, sshPort, user, key] = fields;
  if (!address.ok) return err(`inventory.ini: ansible_host ${address.error}`);
  if (!sshPort.ok) return err(`inventory.ini: ansible_port ${sshPort.error}`);
  if (!user.ok) return err(`inventory.ini: ansible_user ${user.error}`);
  if (!key.ok) return err(`inventory.ini: ansible_ssh_private_key_file ${key.error}`);
  return ok<Inventory>({ host: address.value, port: sshPort.value, user: user.value, key: key.value });
};

/** An app's config is plaintext, to be read and diffed; its secrets are in secrets.yml, under app_secrets. */
const appValuesProblem = (appValues: ServerFiles["appValues"]) =>
  appValues
    .map(({ file, text }) =>
      file.endsWith(".secrets.yml")
        ? `apps/${file}: an app's secrets go in secrets.yml, under app_secrets.${file.replace(/\.secrets\.yml$/, "")}`
        : isEncrypted(text)
          ? `apps/${file} is encrypted; it holds config only — secrets go in secrets.yml, under app_secrets.${file.replace(/\.yml$/, "")}`
          : undefined,
    )
    .find((problem) => problem !== undefined);

/** Where kayra records on a server which kayra set it up: the one place that says so, to setup (-e kayra_dir) and to status. */
const kayraDirOf = (vars: Fields) => {
  const own = vars["kayra_dir"];
  return remotePath(typeof own === "string" ? own : "/opt/kayra");
};

/** What every command may rely on, checked for every server whenever the fleet loads. */
export const parseServer = (files: ServerFiles) => {
  const descriptor = fields(files.descriptor);
  if (!descriptor.ok) return descriptor;
  const parsed = serverSchema.safeParse(descriptor.value);
  if (!parsed.success) return err(serverProblem(parsed.error, descriptor.value));
  const { kind, target, domain, apps } = parsed.data;
  const key = ageKey(parsed.data);
  if (!key.ok) return err(`age_key_file ${key.error}`);
  if (target === "home" && files.inventory === undefined)
    return err("target home needs a hand-written inventory.ini next to it");
  if (target !== "home" && !files.hasTerraform) return err("no terraform/ next to it");
  if (kind === "custom" && files.setup === undefined)
    return err("kind custom needs a setup.yml next to it: the playbook that sets this server up");
  if (files.vars === undefined) return err("no vars.yml next to it");
  if (files.secrets === undefined) return err("no secrets.yml next to it");
  if (isEncrypted(files.vars)) return err("vars.yml is encrypted; it holds settings only — secrets go in secrets.yml");
  if (files.secrets.startsWith("$ANSIBLE_VAULT"))
    return err("secrets.yml is an Ansible Vault; kayra reads SOPS now (see Upgrading to 0.21 in kayra's docs)");
  if (target !== "multipass" && !isEncrypted(files.secrets))
    return err(`target ${target} requires a SOPS-encrypted secrets.yml`);
  const appValues = appValuesProblem(files.appValues);
  if (appValues !== undefined) return err(appValues);
  const vars = fields(files.vars);
  if (!vars.ok) return err(`vars.yml ${vars.error}`);
  const varsChecked = checkVars(vars.value, kind, files.setup);
  if (!varsChecked.ok) return varsChecked;
  const resticBackup = mapping(vars.value["restic_backup"]);
  const backup = resticBackup?.["dir"];
  const backupDir = typeof backup === "string" ? remotePath(backup) : ok(undefined);
  if (!backupDir.ok) return err(`vars.yml: restic_backup.dir ${backupDir.error}`);
  const kayraDir = kayraDirOf(vars.value);
  if (!kayraDir.ok) return err(`vars.yml: kayra_dir ${kayraDir.error}`);
  const versionFile = remotePath(`${kayraDir.value}/version`);
  if (!versionFile.ok) return versionFile;
  const setupCommit = remotePath(`${kayraDir.value}/setup-commit`);
  if (!setupCommit.ok) return setupCommit;
  const appsCommit = remotePath(`${kayraDir.value}/apps-commit`);
  if (!appsCommit.ok) return appsCommit;
  const inventory = files.inventory === undefined ? ok(undefined) : inventoryOf(files.inventory);
  if (!inventory.ok) return inventory;
  const declared: unknown = descriptor.value["apps"];
  const entries = Array.isArray(declared) ? declared : [];
  return ok<Server>({
    name: files.name,
    dir: files.dir,
    kind,
    target,
    domain,
    secrets: { file: within(files.dir, "secrets.yml"), encrypted: isEncrypted(files.secrets), key: key.value },
    apps: apps.map((app, index) => typed<App>({ name: app.name, repo: app.repo, path: app.path, entry: mapping(entries[index]) ?? {} })),
    hasTerraform: files.hasTerraform,
    buildsVm: target === "home" && vars.value["vm"] !== undefined,
    usesAcmeDns: typeof vars.value["acme_dns"] === "string" && vars.value["acme_dns"] !== "",
    inventory: inventory.value,
    backupDir: backupDir.value,
    backsUpDatabases: resticBackup?.["app_databases"] !== undefined,
    kayraDir: kayraDir.value,
    versionFile: versionFile.value,
    commitFiles: { setup: setupCommit.value, apps: appsCommit.value },
    hasSetup: files.setup !== undefined,
    roles: files.roles,
    vars: vars.value,
    files: { vars: files.vars, secrets: files.secrets, setup: files.setup, appValues: files.appValues },
  });
};
