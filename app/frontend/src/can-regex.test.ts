import { describe, expect, it } from "vitest";
import { CAN_PATTERN, SNIPPET_LIMIT, snippetLine } from "./can-regex";

describe("CAN log samples", () => {
  it("showcases full field names for the CLI and timing dialog", () => {
    expect(new RegExp(CAN_PATTERN).exec("10000 can1 EXT FD 123#AA55")?.groups).toEqual({
      ts_us: "10000", channel: "can1", extended: "EXT", kind: "FD", id: "123", data: "AA55",
    });
  });
  it("keeps padding and omits one trailing line break", () => {
    for (const ending of ["", "\r", "\n", "\r\n"]) {
      expect(snippetLine("  123#00 " + ending)).toBe("  123#00 ");
    }
    for (const text of [" ", "\t\n", "123#\r\n123#\n", "123#\n\n"]) {
      expect(() => snippetLine(text)).toThrow(/一行/);
    }
    expect(() => snippetLine("A".repeat(SNIPPET_LIMIT + 1))).toThrow(/过长/);
  });
});
