import { err, ok } from "../../lib/result.ts";
import type { Adapter, Validity } from "./forge.ts";
import { until } from "./validity.ts";
import { typed } from "../../lib/typed.ts";
import { header, hmacMatches } from "../http/webhook.ts";

/** GitHub's REST API; webhooks signed `X-Hub-Signature-256: sha256=<hex>`. */
export const github: Adapter = {
  api: (repo, token, fetch) => ({
    postStatus: async (commit, status) => {
      const response = await fetch(`https://api.github.com/repos/${repo.owner}/${repo.name}/statuses/${commit}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        body: JSON.stringify({ state: status.state, context: status.context, description: status.description, target_url: status.target }),
      }).catch(() => undefined);
      if (response === undefined) return err("no answer");
      return response.ok ? ok(undefined) : err(`HTTP ${String(response.status)}`);
    },
  } as const),
  // Every answer to a token with an end names it; /rate_limit takes any token and counts against nothing.
  validity: async (_origin, token, ask) => {
    const answer = await ask("https://api.github.com/rate_limit", { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" });
    return until(answer, (given) => {
      const end = given.header("github-authentication-token-expiration");
      return end === undefined ? typed<Validity>({ kind: "lasting" }) : typed<Validity>({ kind: "until", at: Date.parse(end) });
    });
  },
  signed: (secret, body, headers) => {
    const hub = header(headers, "x-hub-signature-256");
    return hub?.startsWith("sha256=") === true && hmacMatches(secret, body, hub.slice(7));
  },
};
