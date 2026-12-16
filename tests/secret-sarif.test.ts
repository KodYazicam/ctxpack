import { describe, expect, it } from "vitest";
import { scanSecrets } from "../src/mcp-tools.js";
import { formatSarif } from "../src/sarif.js";

describe("SARIF for the new secret kinds", () => {
  it("emits one rule per kind without ever including the secret", () => {
    const text = [
      "DB_PASSWORD=hunter2hunter2",
      "postgres://admin:S3cretPassw0rd@db:5432/prod",
      "Authorization: Bearer abcdefgh12345678",
    ].join("\n");
    const result = scanSecrets({ text });
    const sarif = JSON.parse(formatSarif(result, "1.4.0"));
    expect(sarif.runs[0].tool.driver.rules.map((rule: { id: string }) => rule.id)).toEqual([
      "ctxpack/authorization",
      "ctxpack/env-secret",
      "ctxpack/url-password",
    ]);
    expect(sarif.runs[0].results).toHaveLength(3);
    const document = JSON.stringify(sarif);
    expect(document).not.toContain("hunter2hunter2");
    expect(document).not.toContain("S3cretPassw0rd");
    expect(document).not.toContain("abcdefgh12345678");
  });
});
