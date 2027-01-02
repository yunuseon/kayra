import { kindOf, onlyListed, type Access } from "../../core/access/model.ts";

/** `kayra access --json`: the shape cli.md documents. */
export const accessJson = (all: readonly Access[]) => ({
  onlyListed: onlyListed(all),
  servers: all.map((each) => ({
    name: each.server.name,
    kind: each.server.kind,
    target: each.server.target,
    result: kindOf(each),
    operatorsListed: each.listed,
    ssh: each.ssh.kind === "read"
      ? { keys: each.ssh.keys.map(({ account, fingerprint, comment, name }) => ({ account, fingerprint, comment, operator: name ?? null })), others: each.ssh.others, everyAccount: each.ssh.everyAccount }
      : null,
    reason: each.ssh.kind === "unread" ? each.ssh.reason : null,
    secrets: each.secrets === undefined ? null : each.secrets.keys.map((key) => ({ key, named: each.secrets?.unnamed.includes(key) !== true })),
    staff: each.staff,
  })),
} as const);
