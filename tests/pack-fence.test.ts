import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// This file measures the markdown fence search, not the tokenizer. A real
// tokenizer (tiktoken when it is installed) spends seconds encoding a 200 KB
// run of one repeated character, which would hide the fence cost behind it,
// so the estimate is a cheap linear stand-in: the fence a pack chooses does
// not depend on it.
vi.mock("../src/tokens.js", () => ({
  estimateTokens: (text: string) => Math.ceil(text.length / 4),
}));

import { pack } from "../src/pack.js";

describe("markdown fence", () => {
  it("finds the fence length in one pass over a long backtick run", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-fence-long-"));
    // A run of n backticks used to cost n re-searches of O(n) bytes (the
    // candidate fence grew by one and the whole content was scanned again):
    // 200 KB took about 26 seconds. One pass is milliseconds, so this bound
    // is generous while the quadratic scan misses it by an order of magnitude.
    writeFileSync(join(dir, "ticks.md"), "`".repeat(200_000));
    const started = performance.now();
    const result = pack({ root: dir, format: "markdown", tree: false, maxTokens: 1_000_000 });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2000);
    // One longer than the longest run, so the block cannot be closed early.
    expect(result.output).toContain("`".repeat(200_001) + "md");
  });
});
