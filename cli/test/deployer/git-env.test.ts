import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { gitEnv } from "../../src/deployer/build/builder.ts";

test("git sends the platform's token as a header, and none without one: a forge refuses an empty login even for a public repository", () => {
  deepStrictEqual(gitEnv(""), { GIT_TERMINAL_PROMPT: "0" });
  strictEqual(gitEnv("t")["GIT_CONFIG_VALUE_0"], `Authorization: Basic ${Buffer.from("x-access-token:t").toString("base64")}`);
});
