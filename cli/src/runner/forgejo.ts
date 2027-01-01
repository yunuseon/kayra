import { z } from "zod";
import { parseInfrastructureJobRequest, type InfrastructureJobRequest } from "../contracts/infrastructure-job.ts";

const segment = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/).max(128);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const token = z.string().min(1).max(512).regex(/^[A-Za-z0-9._~-]+$/);
const runId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const providerSchema = z.strictObject({
  url: z.url(), owner: segment, repo: segment, workflow: segment.regex(/\.ya?ml$/),
  ref: z.string().regex(/^refs\/(heads|tags)\/[A-Za-z0-9][A-Za-z0-9_./-]*$/), commit,
  lab: z.boolean().default(false),
}).readonly();
type Provider = z.infer<typeof providerSchema>;

const runSchema = z.object({
  id: runId, index_in_repo: runId, workflow_id: z.string(), commit_sha: commit,
  trigger_event: z.string(), trigger_user: z.object({ id: runId }).readonly(),
  event_payload: z.string().max(512_000), status: z.string(),
}).readonly();
const eventSchema = z.object({
  ref: z.string(), workflow: z.string(),
  repository: z.object({ full_name: z.string() }).readonly(),
  inputs: z.object({ request_id: z.uuid(), request: z.string().max(8192) }).readonly(),
}).readonly();
const runsSchema = z.object({ workflow_runs: z.array(z.unknown()).readonly() }).readonly();

const runningSchema = z.object({
  workflow_runs: z.array(z.looseObject({ id: runId, workflow_id: z.string(), status: z.string() }).readonly()).readonly(),
}).readonly();

const json = (text: string): unknown => JSON.parse(text);
const matchesRequestId = (raw: unknown, id: string) => {
  const run = runSchema.safeParse(raw);
  if (!run.success) return false;
  try { return eventSchema.parse(json(run.data.event_payload)).inputs.request_id === id; } catch { return false; }
};

export const forgejo = (provider: Provider, credential: string, fetcher = fetch) => {
  const url = new URL(provider.url);
  const local = ["127.0.0.1", "::1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" ||
    (url.protocol !== "https:" && !(provider.lab && local && url.protocol === "http:"))) {
    throw new Error("Forgejo requires HTTPS; plain HTTP is available only for a loopback lab");
  }
  const root = url.href.replace(/\/$/, "");
  const repo = `${provider.owner}/${provider.repo}`;
  const api = `${root}/api/v1/repos/${repo}/actions`;
  const headers = { Authorization: "token " + token.parse(credential), Accept: "application/json" };
  const call = (path: string, options?: Readonly<{ body: string }>) =>
    fetcher(api + path, { headers: options === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      ...(options === undefined ? {} : { method: "POST", body: options.body }), redirect: "error", signal: AbortSignal.timeout(10_000) });
  const result = async (path: string): Promise<unknown> => {
    const response = await call(path);
    if (!response.ok) throw new Error(`Forgejo request failed (HTTP ${String(response.status)})`);
    return response.json();
  };
  const verified = (data: unknown) => {
    const run = runSchema.parse(data);
    const event = eventSchema.parse(json(run.event_payload));
    if (run.workflow_id !== provider.workflow || run.commit_sha !== provider.commit || run.trigger_event !== "workflow_dispatch" ||
        event.ref !== provider.ref || event.workflow !== ".forgejo/workflows/" + provider.workflow || event.repository.full_name !== repo) {
      throw new Error("Forgejo run does not match the pinned workflow");
    }
    const parsed = parseInfrastructureJobRequest(json(event.inputs.request));
    if (!parsed.ok || parsed.value.requestId !== event.inputs.request_id || parsed.value.operation !== "plan") {
      throw new Error("Forgejo run does not carry an allowed plan request");
    }
    return Object.freeze({ request: parsed.value, actor: `forgejo:${String(run.trigger_user.id)}`,
      id: run.id, state: run.status, url: `${root}/${repo}/actions/runs/${String(run.index_in_repo)}` });
  };
  const isVerified = (data: unknown) => { try { verified(data); return true; } catch { return false; } };
  return Object.freeze({
    submit: async (request: InfrastructureJobRequest) => {
      if (request.operation !== "plan") throw new Error("This provider accepts plan only");
      try {
        const response = await call(`/workflows/${provider.workflow}/dispatches`, { body: JSON.stringify({
          ref: provider.ref, inputs: { request_id: request.requestId, request: JSON.stringify(request) },
        }) });
        if (response.ok) return;
        if (response.status < 500 && response.status !== 408) throw new Error(`Forgejo refused dispatch (HTTP ${String(response.status)})`);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Forgejo refused dispatch")) throw error;
      }
      throw new Error("Dispatch outcome is unknown; check the same request ID with runner status");
    },
    read: async (id: number) => {
      const expected = runId.parse(id);
      const run = verified(await result(`/runs/${String(expected)}`));
      if (run.id !== expected) throw new Error("Forgejo returned a different run ID");
      return run;
    },
    /** Runs in progress now: a finished or cancelled one is never picked up. */
    live: async () => {
      const query = `status=running&event=workflow_dispatch&workflow_id=${provider.workflow}&limit=50`;
      const { workflow_runs: entries } = runningSchema.parse(await result(`/runs?${query}`));
      return Object.freeze(entries
        .filter((entry) => entry.workflow_id === provider.workflow && entry.status === "running")
        .map((entry) => ({ id: entry.id, allowed: isVerified(entry) } as const))
        .toSorted((a, b) => a.id - b.id));
    },
    // Bound each lookup. An empty result reports no match within the scanned pages.
    status: async (id: string) => {
      const requestId = z.uuid().parse(id);
      const pages = Array.from({ length: 5 }, (_, i) => i + 1);
      const readPage = async (page: number) => runsSchema.parse(await result(`/runs?limit=50&page=${String(page)}`)).workflow_runs;
      const matches = [];
      for (const page of pages) {
        const entries = await readPage(page);
        // eslint-disable-next-line functional/immutable-data -- bounded, request-local page accumulation
        matches.push(...entries.filter((entry) => matchesRequestId(entry, requestId)).map(verified));
        if (entries.length < 50) break;
      }
      return Object.freeze(matches);
    },
  });
};
