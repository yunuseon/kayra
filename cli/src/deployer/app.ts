import { typed } from "../lib/typed.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { all, err, ok } from "../lib/result.ts";
import { appName, databaseName, serviceName, type AppName, type DatabaseName, type ServiceName } from "./brand.ts";

/** A Postgres database the app declares: which service runs it, and its name there. */
export type Database = { readonly service: ServiceName; readonly name: DatabaseName };

/**
 * An app as the operator registered it (`kayra apps`, the app role):
 * /opt/platform/apps/<app>.json. What may deploy where comes from here, never
 * from the app's repository: only the compose file list is read at the commit.
 */
export type App = {
  readonly name: AppName;
  readonly repo: string;
  readonly ref: string;
  /** The app's root inside its repository. */
  readonly path: string;
  /** The hostnames its routers may claim. */
  readonly hosts: readonly string[];
  /** Secret keys, each a file under app-secrets/<app>/. */
  readonly secrets: readonly string[];
  /** What a server that backs up its apps' databases dumps. */
  readonly databases: readonly Database[];
};

const strings = (value: unknown, pattern: RegExp) =>
  Array.isArray(value) && value.every((item): item is string => typeof item === "string" && pattern.test(item))
    ? typed<readonly string[]>(Object.freeze([...value]))
    : undefined;

export const field = (record: object, key: string) => {
  const value: unknown = Reflect.get(record, key);
  return value;
};

/** A registration from before databases were declared has none. */
const databasesOf = (value: unknown) => {
  if (value === undefined) return ok<readonly Database[]>([]);
  if (!Array.isArray(value)) return err("databases malformed");
  return all(value.map((each: unknown) => {
    if (typeof each !== "object" || each === null) return err("databases malformed");
    const service = serviceName(String(field(each, "service")));
    const name = databaseName(String(field(each, "name")));
    if (!service.ok) return service;
    return name.ok ? ok<Database>({ service: service.value, name: name.value }) : name;
  }));
};

export const parseApp = (expected: string, json: unknown) => {
  if (typeof json !== "object" || json === null) return err(`${expected}: not an object`);
  const name = field(json, "name");
  const repo = field(json, "repo");
  const ref = field(json, "ref");
  const path = field(json, "path");
  const hosts = strings(field(json, "hosts"), /^[a-z0-9.-]+$/);
  const secrets = strings(field(json, "secrets"), /^[A-Z][A-Z0-9_]*$/);
  if (name !== expected) return err(`${expected}: registered as ${String(name)}`);
  const minted = appName(expected);
  if (!minted.ok) return minted;
  if (typeof repo !== "string" || !/^(https?|ssh):\/\//.test(repo)) return err(`${expected}: repo ${String(repo)}`);
  if (typeof ref !== "string" || !/^[\w./-]+$/.test(ref)) return err(`${expected}: ref ${String(ref)}`);
  if (typeof path !== "string" || path.split("/").includes("..")) return err(`${expected}: path ${String(path)}`);
  if (hosts === undefined || secrets === undefined) return err(`${expected}: hosts or secrets malformed`);
  const databases = databasesOf(field(json, "databases"));
  if (!databases.ok) return err(`${expected}: ${databases.error}`);
  return ok<App>({ name: minted.value, repo, ref, path, hosts, secrets, databases: databases.value });
};

/** An app registered on this server, from <platformDir>/apps/<name>.json. */
export const registered = (platformDir: string, name: string) => {
  const path = join(platformDir, "apps", `${name}.json`);
  if (!appName(name).ok || !existsSync(path)) return err(`${name} is not registered here`);
  try {
    return parseApp(name, JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    return err(`${path}: ${String(error)}`);
  }
};

/** Every app registered here, and the names of registrations that cannot be read. */
export const registrations = (platformDir: string) => {
  const dir = join(platformDir, "apps");
  const records = (existsSync(dir) ? readdirSync(dir) : []).flatMap((file) => {
    if (!file.endsWith(".json")) return Object.freeze([]);
    const name = file.slice(0, -5);
    const result = registered(platformDir, name);
    return Object.freeze([result.ok ? Object.freeze({ app: result.value }) : Object.freeze({ invalid: appName(name).ok ? name : "invalid filename" })]);
  });
  return Object.freeze({
    apps: Object.freeze(records.flatMap((record) => "app" in record ? Object.freeze([record.app]) : Object.freeze([]))),
    invalid: Object.freeze(records.flatMap((record) => "invalid" in record ? Object.freeze([record.invalid]) : Object.freeze([]))),
  });
};
