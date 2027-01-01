// Visitors, as the blue/green lab has them: pages read, orders placed, and
// requests that take 20 seconds, on fresh and on kept connections, until
// SIGTERM. Prints one line per host; exits 1 if any request failed.
//   node load.mjs <server address> <file for the orders that were accepted>
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import https from "node:https";

const [address, accepted] = process.argv.slice(2);
const agents = [new https.Agent({ keepAlive: true }), new https.Agent({ keepAlive: false })];
const lookup = (_, options, done) => (options.all ? done(null, [{ address, family: 4 }]) : done(null, address, 4));
const seen = { www: [], slow: [], orders: [], jobs: [] };
const placed = [];

const visit = (name, { host = name, path = "/", body, timeout = 10_000 }, turn) => {
  const at = Date.now();
  const end = (status, text) => {
    seen[name].push({ at, ok: status === 200, why: String(status || text), version: text.split(" ")[0] });
    if (body !== undefined && status === 200) placed.push(body);
  };
  const request = https.request({
    host: `${host}.lab.test`, servername: `${host}.lab.test`, path, lookup, rejectUnauthorized: false,
    agent: agents[turn % 2], method: body === undefined ? "GET" : "POST",
  }, (response) => {
    response.toArray().then((chunks) => end(response.statusCode, Buffer.concat(chunks).toString()), (error) => end(0, error.code));
  });
  request.setTimeout(timeout, () => request.destroy(Object.assign(new Error(), { code: "TIMEOUT" })));
  request.on("error", (error) => end(0, error.code));
  request.end(body);
};

let turn = 0;
const timer = setInterval(() => {
  turn += 1;
  visit("www", {}, turn);
  visit("orders", { body: randomUUID() }, turn);
  if (turn % 2 === 0) visit("jobs", {}, turn / 2);
  if (turn % 20 === 0) visit("slow", { host: "www", path: "/slow", timeout: 45_000 }, turn / 20);
}, 100);

process.once("SIGTERM", () => {
  clearInterval(timer);
  setTimeout(() => {
    writeFileSync(accepted, `${placed.join("\n")}\n`);
    const failures = Object.entries(seen).map(([name, requests]) => {
      const failed = requests.filter((request) => !request.ok);
      const away = failed.length === 0 ? 0 : (Math.max(...failed.map(({ at }) => at)) - Math.min(...failed.map(({ at }) => at))) / 1000;
      const versions = [...new Set(requests.filter((request) => request.ok).map((request) => request.version))].join(" → ");
      console.log(`${name}: ${requests.length} requests, ${failed.length} failed${failed.length === 0 ? "" : ` over ${away.toFixed(1)} s (${[...new Set(failed.map(({ why }) => why))].join(", ")})`}; ${versions}`);
      return failed.length;
    });
    process.exit(failures.some((count) => count > 0) ? 1 : 0);
  }, 22_000);
});
