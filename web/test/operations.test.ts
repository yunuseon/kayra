import { describe, expect, test } from "vitest";
import { defaults, fields, inputOf } from "../src/operations.ts";

describe("catalog forms", () => {
  const schema = {
    type: "object",
    properties: {
      server: { type: "string", minLength: 1 },
      ref: { type: "string" },
      noPrs: { type: "boolean", default: false },
    },
    required: ["server"],
  };
  test("optional blanks are omitted and booleans preserved", () => {
    const values = defaults(schema, { server: "lab", noPrs: true });
    expect(inputOf(schema, values)).toEqual({ server: "lab", noPrs: true });
    expect(inputOf(schema, { ...values, noPrs: false, ref: "feature/ui" })).toEqual({
      server: "lab",
      noPrs: false,
      ref: "feature/ui",
    });
  });
  test("unsupported schemas cannot silently become usable text inputs", () => {
    expect(
      fields({ properties: { nested: { type: "object" }, numbers: { type: "array", items: { type: "number" } } } }).every(
        (field) => !field.supported,
      ),
    ).toBe(true);
  });
});
