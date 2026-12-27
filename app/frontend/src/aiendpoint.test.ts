import { describe, expect, it } from "vitest";
import { baseUrlProblem, endpoint, loopback } from "./aiendpoint";

describe("AI settings address feedback", () => {
  it("compares full destination routes, normalizes ports and preserves custom API versions", () => {
    expect(endpoint("https://ONE.example:443/v1/")).toBe(endpoint("https://one.example"));
    expect(endpoint("https://one.example/tenant/v1/chat/completions")).toBe("https://one.example/tenant/v1");
    expect(endpoint("https://one.example/paas/v4/")).toBe("https://one.example/paas/v4");
    expect(endpoint("https://one.example/v2/models")).toBe("https://one.example/v2");
    expect(endpoint("http://[::1]:1000")).toBe("http://[::1]:1000/v1");
  });

  it("requires a valid host with no embedded credentials, query or fragment", () => {
    for (const url of ["https:///v1", "http://host:0", "https://a@host", "https://test/x?query", "http://host#",
      "https://bad\\path", "https://[::1]:65536", "http://in valid"]) {
      expect(baseUrlProblem(url)).not.toBe("");
      expect(endpoint(url)).toBe("");
    }
    expect(loopback("http://127.1")).toBe(true);
    expect(loopback("http://[::1]:9")).toBe(true);
    expect(loopback("http://127.demo.example")).toBe(false);
    expect(loopback("http://localhost.example")).toBe(false);
  });
});
