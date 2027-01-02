import { deepStrictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { appOwner } from "../../src/deployer/brand.ts";
import { appendLog, replaceFile } from "../../src/deployer/runs/store.ts";
import { name, rid } from "./support.ts";

test("a write that fails leaves the file before it whole", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-store-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "meta.json");
  writeFileSync(path, "before");
  mkdirSync(`${path}.tmp`);
  throws(() => { replaceFile(path, "after"); });
  deepStrictEqual(readFileSync(path, "utf8"), "before");
});

test("a log that cannot be written does not end the run", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kayra-store-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const said = mock.method(console, "error", () => undefined);
  t.after(() => { said.mock.restore(); });
  appendLog(dir, appOwner(name("shop")), rid, "a line");
  deepStrictEqual(said.mock.callCount(), 1);
});
