import { z } from "zod";
import type { Server } from "../fleet/model.ts";
import type { Change } from "../status/model.ts";
import { typed } from "../../lib/typed.ts";

/** One thing on a server that is not as the fleet says: the task that would put it right, and where. */
export type Difference = { readonly what: string; readonly detail: string | undefined };

export type Compared =
  | { readonly kind: "same" }
  /** `undeployed`: the changes this checkout holds that no setup brought to the server, which may be the differences. */
  | { readonly kind: "differs"; readonly differences: readonly Difference[]; readonly undeployed: readonly Change[] }
  | { readonly kind: "not-compared"; readonly reason: string };

export type Report = { readonly server: Server; readonly compared: Compared };

export const comparedKinds = ["same", "differs", "not-compared"] as const satisfies readonly Compared["kind"][];

const object = (line: string) => {
  try {
    return typed<unknown>(JSON.parse(line));
  } catch {
    return undefined;
  }
};

/** One line of KAYRA_CHANGES, as ansible/callback_plugins/kayra.py writes it. */
const changeLine = z.object({ task: z.string(), label: z.string(), detail: z.string() });

/** What the playbooks would change, each thing once. */
export const ansibleDifferences = (text: string) =>
  Object.freeze(
    text.split("\n").flatMap((line) => {
      const read = changeLine.safeParse(object(line));
      if (!read.success) return typed<readonly Difference[]>([]);
      const { task, label, detail } = read.data;
      return typed<readonly Difference[]>([{ what: label === "" ? task : `${task} · ${label}`, detail: detail === "" ? undefined : detail }]);
    }),
  );

const tofuChange = z.object({ type: z.literal("planned_change"), change: z.object({ resource: z.object({ addr: z.string() }), action: z.string() }) });
const tofuError = z.object({ type: z.literal("diagnostic"), "@level": z.literal("error"), "@message": z.string() });

/** What `tofu plan -json` would change; a data source it would read changes nothing. */
export const tofuDifferences = (output: string) =>
  Object.freeze(
    output.split("\n").flatMap((line) => {
      const read = tofuChange.safeParse(object(line));
      return typed<readonly Difference[]>(read.success && read.data.change.action !== "read" ? [{ what: `OpenTofu › ${read.data.change.resource.addr}`, detail: read.data.change.action }] : []);
    }),
  );

const atMost = 3;

/** Why a comparison stopped, in a few lines: what kayra said, else tofu's errors, else from Ansible's first ✗ on. */
export const reasonOf = (step: string, said: readonly string[], output: string) => {
  const lines = output.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const errors = lines.flatMap((line) => {
    const read = tofuError.safeParse(object(line));
    return read.success ? [read.data["@message"]] : typed<readonly string[]>([]);
  });
  const failed = lines.findIndex((line) => line.startsWith("✗"));
  const why = [said.map((line) => line.trim()).filter((line) => line !== ""), errors, failed < 0 ? [] : lines.slice(failed)].find((each) => each.length > 0) ?? lines.slice(-1);
  return [step, ...why.slice(0, atMost)].join(": ");
};

/** Whether every server was compared and is as the fleet says. */
export const inStep = (reports: readonly Report[]) => reports.every(({ compared }) => compared.kind === "same");
