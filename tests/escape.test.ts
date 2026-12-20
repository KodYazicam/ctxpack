import { describe, expect, it } from "vitest";
import { quotePathBytes, unquotePathBytes } from "../src/escape.js";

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

describe("unquotePathBytes", () => {
  it("round-trips every byte through the quoted form", () => {
    const bytes = Buffer.from([...Array(256).keys()]);
    const parsed = unquotePathBytes(quotePathBytes(bytes));
    expect(parsed?.equals(bytes)).toBe(true);
  });

  it("handles short escapes, octal escapes, and literal UTF-8", () => {
    expect(unquotePathBytes('"a\\tb\\n"')?.toString("latin1")).toBe("a\tb\n");
    expect(unquotePathBytes('"\\377\\0"')?.toString("latin1")).toBe("\xff\0");
    expect(unquotePathBytes('"café.txt"')?.toString("utf8")).toBe("café.txt");
  });

  it("keeps a literal astral character as one code point", () => {
    // git with core.quotePath=false leaves non-ASCII text literal inside the
    // quotes it adds for a special character, so a quoted name can hold both an
    // emoji and an escape. Encoding each UTF-16 half turned the emoji into two
    // U+FFFD and the decoded path no longer named the file.
    expect(unquotePathBytes('"😀\\377"')?.toString("hex")).toBe("f09f9880ff");
    expect(unquotePathBytes('"\\😀"')?.toString("hex")).toBe("f09f9880");
  });

  it("rejects text that is not a complete quoted string", () => {
    expect(unquotePathBytes("plain")).toBeNull();
    expect(unquotePathBytes('"open')).toBeNull();
    expect(unquotePathBytes('"trailing\\"')).toBeNull();
  });
});
