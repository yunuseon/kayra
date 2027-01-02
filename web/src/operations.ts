import type { OperationInfo, OperationName, ServerFacts } from "../../cli/src/clients/wire/contract.gen.ts";
import { typed } from "./typed.ts";

/**
 * What the browser offers: reading a fleet, and deploying to it. Everything
 * else is the command line's and the agent tools'. A server without the
 * platform is brought up to date by setup, so there that is its deploy.
 */
export const reaches = {
  deploy: { label: "Deploy", icon: "↑" },
  setup: { label: "Setup", icon: "⚙" },
  plan: { label: "Plan", icon: "≡" },
  verify: { label: "Verify", icon: "✓" },
  "app.runs": { label: "App runs", icon: "≡" },
  "app.log": { label: "App log", icon: "≡" },
  "app.deploy": { label: "Deploy app", icon: "↑" },
  "app.releases": { label: "App releases", icon: "≡" },
  "app.rollback": { label: "Roll back app", icon: "↶" },
  validate: { label: "Validate", icon: "✓" },
  doctor: { label: "Doctor", icon: "✓" },
} satisfies Readonly<Partial<Record<OperationName, { readonly label: string; readonly icon: string }>>>;

export type Offered = keyof typeof reaches;
export type OfferedInfo = OperationInfo & { readonly name: Offered };
/** The catalog, as far as the browser offers it. */
export const offered = (catalog: readonly OperationInfo[]) =>
  Object.freeze(catalog.filter((info): info is OfferedInfo => Object.hasOwn(reaches, info.name)));

export type Draft = { readonly name: Offered; readonly input: Readonly<Record<string, unknown>> };
export type Values = Readonly<Record<string, string | boolean>>;
type Schema = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);
const object = (value: unknown) => (isObject(value) ? value : typed<Schema>({}));
const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : typed<readonly string[]>([]);

export type Field = {
  readonly name: string;
  readonly type: unknown;
  readonly required: boolean;
  readonly description: string;
  readonly choices: readonly string[];
  readonly default: unknown;
  readonly minLength: number | undefined;
  readonly pattern: string | undefined;
  readonly supported: boolean;
};
export const fields = (schema: Schema) =>
  Object.freeze(Object.entries(object(schema["properties"])).map(([name, value]) => {
    const field = object(value);
    return {
      name,
      type: field["type"],
      required: strings(schema["required"]).includes(name),
      description: typeof field["description"] === "string" ? field["description"] : "",
      choices: strings(field["enum"]),
      default: field["default"],
      minLength: typeof field["minLength"] === "number" ? field["minLength"] : undefined,
      pattern: typeof field["pattern"] === "string" ? field["pattern"] : undefined,
      supported: field["type"] === "string" || field["type"] === "boolean",
    } as const;
  }));

const editValue = (value: unknown) =>
  typeof value === "boolean" || typeof value === "string" ? value : typed<string | boolean>("");
export const defaults = (schema: Schema, seed: Schema) =>
  Object.freeze(Object.fromEntries(fields(schema).map((field) => [field.name, editValue(seed[field.name] ?? field.default)] as const)));

export const inputOf = (schema: Schema, values: Values) =>
  Object.freeze(Object.fromEntries(
    fields(schema).flatMap((field) => {
      const value = values[field.name];
      if (field.type === "boolean") return typed<readonly (readonly [string, unknown])[]>([[field.name, value === true]]);
      if (typeof value !== "string" || value === "") return typed<readonly (readonly [string, unknown])[]>([]);
      return typed<readonly (readonly [string, unknown])[]>([[field.name, value]]);
    }),
  ));

export const onServer = (catalog: readonly OperationInfo[], server: ServerFacts) =>
  Object.freeze(offered(catalog).filter(
    (operation) =>
      (operation.scope === "app" && server.kind === "platform") ||
      (operation.scope === "server" &&
        server.commands.some((name) => name === operation.name) &&
        !(operation.name === "setup" && server.kind === "platform")),
  ));
