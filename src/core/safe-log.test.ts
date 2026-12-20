import { describe, expect, it } from "vitest";
import { safeSerialize } from "./safe-log.js";

describe("safe logging", () => {
  it("redacts credential-shaped keys and bearer tokens", () => {
    const output = safeSerialize({ clientSecret: "secret-value", authorization: "Bearer abc.def.ghi", nested: { token: "token-value" } });
    expect(output).not.toContain("secret-value");
    expect(output).not.toContain("abc.def.ghi");
    expect(output).not.toContain("token-value");
    expect(output).toContain("[REDACTED]");
  });

  it("redacts tsck_ and tscs_ prefixed tokens in free text", () => {
    const output = safeSerialize({
      message: "failed for tsck_live_example12345 and tscs_live_secret67890",
    });
    expect(output).not.toContain("tsck_live_example12345");
    expect(output).not.toContain("tscs_live_secret67890");
    expect(output).toContain("[REDACTED]");
  });

  it("redacts access tokens in free text but keeps failure codes readable", () => {
    const output = safeSerialize({ error: "token eyJraWQiOiJr.eyJzdWIiOiJj.c2ln failed" });
    expect(output).not.toContain("eyJ");
    expect(output).toContain("failed");
    const event = { event: "quote_refresh_failed", code: "auth-revoked", requestId: "01HXYZABCDEFG123456789" };
    expect(JSON.parse(safeSerialize(event))).toEqual(event);
  });
});
