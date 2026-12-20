import { describe, expect, test } from "vitest";
import { parseAccessConfig } from "../../src/config/AccessConfig.ts";

const issuer = {
  name: "aws-sts",
  kind: "machine",
  issuer: "https://example.tokens.sts.global.api.aws",
  audience: "human-review",
  algorithms: ["ES384"],
};

const config = (issuerOverrides: Record<string, unknown>) => ({
  issuers: [{ ...issuer, ...issuerOverrides }],
  allowed_machine_principals: [],
  allowed_human_emails: [],
});

describe("parseAccessConfig issuer algorithms", () => {
  test("accepts an asymmetric algorithm list", () => {
    const parsed = parseAccessConfig(
      config({ algorithms: ["ES384", "RS256"] }),
    );
    expect(parsed.issuers[0].algorithms).toEqual(["ES384", "RS256"]);
  });

  test.each([
    ["missing", { algorithms: undefined }],
    ["empty", { algorithms: [] }],
    ["a shared-secret algorithm", { algorithms: ["HS256"] }],
    ["none", { algorithms: ["none"] }],
    ["duplicates", { algorithms: ["ES384", "ES384"] }],
  ])("rejects %s", (_, overrides) => {
    expect(() => parseAccessConfig(config(overrides))).toThrow(
      /Invalid access config/,
    );
  });
});
