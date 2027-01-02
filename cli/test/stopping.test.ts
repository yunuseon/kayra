import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { spawned } from "../src/core/interpreter/process.ts";

// Until Node has collected them, the processes of a group that ended are zombies:
// Linux takes a signal for them, macOS answers EPERM.
test("stopping a program that ended a moment ago, before Node noticed, is no error", async () => {
  const controller = new AbortController();
  const running = spawned(
    ["sh", "-c", "echo ready; exit 3"],
    { stdout: "show", stderr: "show", stdin: { kind: "none" } },
    {},
    {
      output: () => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        controller.abort();
      },
      signal: controller.signal,
    },
  );
  strictEqual((await running).code, 3);
});
