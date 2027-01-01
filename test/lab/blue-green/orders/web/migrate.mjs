// Up to the schema this version's `schema` file names.
import { readFileSync } from "node:fs";
import pg from "pg";
const migrations = [
  "create table orders (id text primary key, at timestamptz not null default now())",
  // The old copy keeps writing rows that know nothing of this column.
  "select pg_sleep(4); alter table orders add column note text not null default ''",
  // The old copy's inserts fail from here on.
  "alter table orders rename column id to number",
];
const client = new pg.Client();
await client.connect();
await client.query("create table if not exists done (step int primary key)");
const { rows } = await client.query("select count(*)::int as steps from done");
const wanted = Number(readFileSync("schema", "utf8"));
for (let step = rows[0].steps; step < wanted; step += 1) {
  await client.query(migrations[step]);
  await client.query("insert into done values ($1)", [step]);
  console.log(`migrated to ${step + 1}`);
}
await client.end();
