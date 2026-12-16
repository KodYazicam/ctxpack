import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findSecrets, redactSecrets } from "../src/secrets.js";

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "golden");
const SEPARATOR = "\n===== expected =====\n";

/**
 * Fixtures are stored as expandable fragments (`{{a:36}}`, `{{hex:32}}`) so
 * no complete credential shape is ever committed. `{{name}}` expands to
 * `name` itself, which lets a fixture split a literal without a table.
 */
function expand(text: string): string {
  return text.replace(/\{\{([^{}]+)\}\}/g, (_, body: string) => {
    const colon = body.lastIndexOf(":");
    if (colon !== -1 && /^\d+$/.test(body.slice(colon + 1))) {
      const seed = body.slice(0, colon);
      const count = Number(body.slice(colon + 1));
      if (seed === "hex") {
        return "0123456789abcdef".repeat(Math.ceil(count / 16)).slice(0, count);
      }
      return seed.repeat(count);
    }
    return body;
  });
}

function read(dir: string, name: string): string {
  return readFileSync(join(GOLDEN, dir, name), "utf8");
}

describe("golden secret fixtures", () => {
  it("redacts every positive and leaves every negative alone", () => {
    const positives = readdirSync(join(GOLDEN, "positives")).sort();
    expect(positives.length).toBeGreaterThanOrEqual(60);
    for (const name of positives) {
      const [rawInput, rawExpected] = read("positives", name).split(SEPARATOR);
      expect(rawExpected, `${name}: missing expected section`).toBeDefined();
      const input = expand(rawInput);
      const expected = expand(rawExpected);
      expect(findSecrets(input).length, `${name}: no hit`).toBeGreaterThan(0);
      expect(redactSecrets(input).text, name).toBe(expected);
    }

    const negatives = readdirSync(join(GOLDEN, "negatives")).sort();
    expect(negatives.length).toBeGreaterThan(0);
    for (const name of negatives) {
      const input = expand(read("negatives", name));
      expect(findSecrets(input), name).toEqual([]);
      expect(redactSecrets(input), name).toEqual({ text: input, count: 0 });
    }
  });
});
