import { describe, expect, it } from "vitest";
import { quotePathBytes } from "../src/escape.js";

describe("quotePathBytes", () => {
  it("keeps printable ASCII and wraps the name in quotes", () => {
    expect(quotePathBytes(Buffer.from("plain name.txt"))).toBe('"plain name.txt"');
  });

  it("escapes control, quote, backslash, and non-ASCII bytes", () => {
    const bytes = Buffer.from([0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x22, 0x5c, 0x1f, 0x7f, 0xff, 0x41]);
    const expected = [
      '"',
      "\\a",
      "\\b",
      "\\t",
      "\\n",
      "\\v",
      "\\f",
      "\\r",
      '\\"',
      "\\\\",
      "\\037",
      "\\177",
      "\\377",
      "A",
      '"',
    ].join("");
    expect(quotePathBytes(bytes)).toBe(expected);
  });
});
