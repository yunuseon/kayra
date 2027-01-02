import { bad, muted, ok, strong, warn, type Line, type Span } from "../../core/text/spans.ts";
import { count } from "../../core/text/plural.ts";
import { kindOf, onlyListed, strangers, type Access, type Key } from "../../core/access/model.ts";
import { typed } from "../../lib/typed.ts";

const row = (label: string, ...said: readonly Span[]) => typed<Line>(["    ", muted(label.padEnd(9)), ...said]);

const grouped = (keys: readonly Key[]) =>
  typed<readonly { readonly account: string; readonly names: readonly string[] }[]>(
    [...new Set(keys.map(({ account }) => account))].map((account) => ({ account, names: [...new Set(keys.filter((key) => key.account === account).map(({ name = "" }) => name))] } as const)),
  );

const described = ({ account, fingerprint, comment }: Key) => `${comment === "" ? "a key without a name" : comment} as ${account} · ${fingerprint}`;

const sshRows = (access: Access) => {
  const { ssh, listed } = access;
  if (ssh.kind === "unread") return typed<readonly Line[]>([row("SSH", warn("not read"), `: ${ssh.reason}`)]);
  const unnamed = listed ? strangers(access) : ssh.keys.filter(({ name }) => name === undefined);
  return typed<readonly Line[]>([
    ...grouped(ssh.keys.filter(({ name }) => name !== undefined)).map(({ account, names }) => row("SSH", names.join(", "), muted(` as ${account}`))),
    ...unnamed.map((key) => (listed ? row("SSH", bad("✗"), ` ${described(key)}: not an operator`) : row("SSH", described(key)))),
    ...ssh.others.map((other) => row("SSH", listed ? bad("✗") : warn("!"), ` ${other} opens an account too`)),
    ...(ssh.keys.length === 0 ? [row("SSH", "no key")] : []),
    ...(ssh.everyAccount ? [] : [row("", muted("only the login's own keys were read: it has no passwordless sudo"))]),
    ...(listed ? [] : [row("", muted("no operators set: kayra leaves these keys as they are"))]),
  ]);
};

/** Each server with its mark and who gets in, then what this cannot see, then the summary. */
export const accessView = (all: readonly Access[]) => {
  const names = Math.max(0, ...all.map(({ server }) => server.name.length));
  const extra = all.filter((each) => kindOf(each) === "extra").length;
  const unknown = all.filter((each) => kindOf(each) === "unknown").length;
  return typed<readonly Line[]>([
    ...all.flatMap((each) => {
      const kind = kindOf(each);
      return typed<readonly Line[]>([
        [kind === "listed" ? ok("✓") : kind === "extra" ? bad("✗") : muted("·"), " ", strong(each.server.name.padEnd(names)), muted(`  ${each.server.kind} on ${each.server.target}`)],
        ...sshRows(each),
        ...(each.secrets?.keys ?? []).map((key) => (each.secrets?.unnamed.includes(key) === true ? row("secrets", bad("✗"), ` ${key}: not in .sops.yaml`) : row("secrets", key))),
        ...(each.staff.length === 0 ? [] : [row("login", each.staff.join(", "))]),
      ]);
    }),
    [],
    [muted("Not seen here: accounts at the hosting provider, the git forge and DNS, and the tokens they gave out.")],
    [
      onlyListed(all) ? ok("✓") : extra > 0 ? bad("✗") : muted("·"), " ", count(all.length, "server"), muted(" · "),
      extra === 0 ? (unknown === 0 ? ok("only those the fleet names") : "nobody found that the fleet does not name") : bad(`${String(extra)} with someone the fleet does not name`),
      ...(unknown === 0 ? [] : [muted(" · "), `${String(unknown)} without a full answer`]),
    ],
  ]);
};
