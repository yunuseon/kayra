import { readFileSync } from "node:fs";
import { z } from "zod";
import { parseInfrastructureJobRequest } from "../contracts/infrastructure-job.ts";
import { openInfrastructureJobs } from "../server/infrastructure-runner/job-store.ts";
import { forgejo, providerSchema } from "./forgejo.ts";
import { watch } from "./watch.ts";
import { work, workerSchema } from "./worker.ts";

const configSchema = z.strictObject({ provider: providerSchema, worker: workerSchema.optional() }).readonly();
const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const help = `Experimental Forgejo plan runner
  kayra runner submit CONFIG REQUEST.json
  kayra runner status CONFIG REQUEST_ID
  kayra runner init CONFIG
  kayra runner work CONFIG
  kayra runner watch CONFIG
  kayra runner receipt CONFIG REQUEST_ID

Set KAYRA_FORGEJO_TOKEN for submit, status, work, and watch. Work uses FORGEJO_RUN_ID;
watch finds the runs itself.`;

const run = async (args: readonly string[]) => {
  const [action, file, value, ...extra] = args;
  if (action === undefined || action === "--help" || action === "-h") { console.log(help); return; }
  if (file === undefined || extra.length !== 0 ||
    (["submit", "status", "receipt"].includes(action) ? value === undefined : value !== undefined)) throw new Error(help);
  const config = configSchema.parse(readJson(file));
  if (action === "submit" || action === "status") {
    const provider = forgejo(config.provider, process.env["KAYRA_FORGEJO_TOKEN"] ?? "");
    if (action === "status") {
      console.log(JSON.stringify(await provider.status(z.uuid().parse(value)), null, 2));
      return;
    }
    const request = parseInfrastructureJobRequest(readJson(z.string().parse(value)));
    if (!request.ok) throw new Error(request.error);
    if (!config.provider.lab) throw new Error("This experiment requires an explicitly enabled lab provider");
    // Make the stable identity visible even when the response is lost.
    console.error(`Request ${request.value.requestId}`);
    await provider.submit(request.value);
    console.log(JSON.stringify({ requestId: request.value.requestId, dispatch: "submitted" }));
    return;
  }
  if (action !== "init" && action !== "work" && action !== "watch" && action !== "receipt") throw new Error(help);
  const worker = config.worker;
  if (worker === undefined || !config.provider.lab) throw new Error("This experiment requires an explicitly enabled lab worker");
  const store = openInfrastructureJobs(worker.database, { fleet: worker.fleet, grants: worker.grants, allowLabSource: "kayraCommit" in worker },
    Date.now, action === "init" ? "initialize" : "existing");
  try {
    if (action === "init") { console.log("Runner state initialized"); return; }
    if (action === "receipt") {
      const result = store.lookup(worker.principal, z.uuid().parse(value));
      if (!result.ok) throw new Error(result.error);
      console.log(JSON.stringify(result.value, null, 2));
      return;
    }
    if (action === "watch") {
      const stopping = new AbortController();
      const stop = () => { stopping.abort(); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      await watch(forgejo(config.provider, process.env["KAYRA_FORGEJO_TOKEN"] ?? ""), store, worker, 5000, stopping.signal);
      return;
    }
    const id = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive()).parse(process.env["FORGEJO_RUN_ID"]);
    const run = await forgejo(config.provider, process.env["KAYRA_FORGEJO_TOKEN"] ?? "").read(id);
    const receipt = await work(store, worker, run);
    console.log(JSON.stringify(receipt));
    // eslint-disable-next-line functional/immutable-data -- return the job outcome to the workflow
    process.exitCode = receipt.state === "succeeded" ? 0 : 1;
  } finally { store.close(); }
};

await run(process.argv.slice(3)).catch((error: unknown) => {
  const message = error instanceof z.ZodError ? "Invalid runner configuration or Forgejo run data" :
    error instanceof Error ? error.message : "Runner operation failed";
  console.error(`kayra runner: ${message}`);
  // eslint-disable-next-line functional/immutable-data -- preserve the CLI failure after printing
  process.exitCode = 1;
});
