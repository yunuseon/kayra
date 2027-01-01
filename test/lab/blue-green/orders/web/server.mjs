// POST / stores the order in its body; GET /ids lists every order there is.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import pg from "pg";
const version = readFileSync("version", "utf8").trim();
const key = Number(readFileSync("schema", "utf8")) < 3 ? "id" : "number";
if (version.startsWith("crash")) throw new Error(`${version} does not start`);
const pool = new pg.Pool({ max: 5 });
pool.on("error", (error) => console.error(error.message));
const handle = async (request) => {
  if (request.method === "POST") {
    const body = (await request.toArray()).join("");
    await pool.query(`insert into orders (${key}) values ($1)`, [body]);
    return version;
  }
  if (request.url === "/ids") return JSON.stringify((await pool.query(`select ${key} as id from orders`)).rows.map((row) => row.id));
  await pool.query("select 1");
  return version;
};
createServer((request, response) => {
  handle(request).then((text) => response.end(text), (error) => { console.error(error.message); response.writeHead(500).end(error.message); });
}).listen(8080);
