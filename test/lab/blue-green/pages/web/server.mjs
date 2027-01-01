// What version it is, a secret as it arrived, and a request that takes 20 seconds.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
const version = readFileSync("version", "utf8").trim();
if (version.startsWith("crash")) throw new Error(`${version} does not start`);
const serve = () => createServer((request, response) => {
  const answer = () => response.end(`${version} ${process.env.GREETING}`);
  if (request.url === "/slow") setTimeout(answer, 20_000);
  else answer();
}).listen(8080);
setTimeout(serve, version.startsWith("late") ? 20_000 : 0);
