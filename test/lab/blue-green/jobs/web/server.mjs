import { readFileSync } from "node:fs";
import { createServer } from "node:http";
const version = readFileSync("version", "utf8").trim();
createServer((_, response) => response.end(version)).listen(8080);
