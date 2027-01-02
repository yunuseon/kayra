import { err, ok } from "../../lib/result.ts";
import type { Adapter, Validity } from "./forge.ts";
import { until } from "./validity.ts";
import { typed } from "../../lib/typed.ts";
import { header, hmacMatches } from "../http/webhook.ts";

/** A Forgejo's API (Gitea's statuses endpoint); webhooks signed `X-Forgejo-Signature: <hex>` (or Gitea's, or GitHub's, which it sends too). */
export const forgejo: Adapter = {
  api: (repo, token, fetch) => ({
    postStatus: async (commit, status) => {
      const response = await fetch(`${repo.origin}/api/v1/repos/${repo.owner}/${repo.name}/statuses/${commit}`, {
        method: "POST",
        headers: { Authorization: `token ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ state: status.state, context: status.context, description: status.description, target_url: status.target }),
      }).catch(() => undefined);
      if (response === undefined) return err("no answer");
      return response.ok ? ok(undefined) : err(`HTTP ${String(response.status)}`);
    },
  } as const),
  // Its tokens have no end, but can be deleted. 403: the token is good and may not read its user.
  validity: async (origin, token, ask) => {
    const answer = await ask(`${origin}/api/v1/user`, { Authorization: `token ${token}` });
    return answer?.status === 403 ? typed<Validity>({ kind: "lasting" }) : until(answer, () => typed<Validity>({ kind: "lasting" }));
  },
  signed: (secret, body, headers) => {
    const hub = header(headers, "x-hub-signature-256");
    const own = header(headers, "x-forgejo-signature") ?? header(headers, "x-gitea-signature");
    return hmacMatches(secret, body, own ?? (hub?.startsWith("sha256=") === true ? hub.slice(7) : undefined));
  },
};
