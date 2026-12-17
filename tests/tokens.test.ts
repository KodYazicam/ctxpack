import { describe, expect, it } from "vitest";
import { estimateTokens, heuristicTokens, splitForEncoding } from "../src/tokens.js";

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

describe("splitForEncoding", () => {
  it("returns nothing for empty text and keeps short text whole", () => {
    expect(splitForEncoding("")).toEqual([]);
    expect(splitForEncoding("hello")).toEqual(["hello"]);
  });

  it("never exceeds the chunk size and rejoins to the original", () => {
    const text = Array.from({ length: 500 }, (_, i) => `line ${i} ${"x".repeat(i % 40)}`).join("\n");
    for (const size of [1, 2, 7, 64, 1000, 4096]) {
      const chunks = splitForEncoding(text, size);
      expect(chunks.join("")).toBe(text);
      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(size);
      }
    }
  });

  it("prefers a newline in the second half of a chunk", () => {
    const text = `${"x".repeat(3000)}\n${"y".repeat(3000)}`;
    const chunks = splitForEncoding(text, 4096);
    expect(chunks[0]).toBe(`${"x".repeat(3000)}\n`);
    expect(chunks.join("")).toBe(text);
  });

  it("does not split a surrogate pair across chunks", () => {
    const text = `${"a".repeat(4095)}😀b`;
    const chunks = splitForEncoding(text, 4096);
    for (const chunk of chunks) {
      expect(isLowSurrogate(chunk.charCodeAt(0))).toBe(false);
      expect(isHighSurrogate(chunk.charCodeAt(chunk.length - 1))).toBe(false);
    }
    expect(chunks.join("")).toBe(text);
  });

  it("keeps a surrogate pair whole even when the size leaves no room", () => {
    // Regression: with size 1 the boundary sat between a high and a low
    // surrogate, the old code stepped back onto the chunk start, and the loop
    // pushed an empty chunk forever (it ran out of memory instead of exiting).
    const text = "a😀b";
    for (const size of [1, 2, 3, 4]) {
      const chunks = splitForEncoding(text, size);
      expect(chunks.join("")).toBe(text);
      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(isLowSurrogate(chunk.charCodeAt(0))).toBe(false);
        expect(isHighSurrogate(chunk.charCodeAt(chunk.length - 1))).toBe(false);
      }
    }
  });

  it("always advances on emoji-only text", () => {
    const text = "😀😀😀😀😀";
    for (let size = 1; size <= 5; size += 1) {
      expect(splitForEncoding(text, size).join("")).toBe(text);
    }
  });

  it("stays linear on one long line without a newline", () => {
    // The newline search used to run on the whole text, rescanning everything
    // before the chunk start: 8 MB took seconds and quadrupled with the size.
    const text = "x".repeat(8_000_000);
    const started = performance.now();
    expect(splitForEncoding(text).join("")).toBe(text);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 30_000);

  it("rejects a size that is not a positive integer", () => {
    expect(() => splitForEncoding("x", 0)).toThrow(/positive integer/);
    expect(() => splitForEncoding("x", -1)).toThrow(/positive integer/);
    expect(() => splitForEncoding("x", 1.5)).toThrow(/positive integer/);
  });
});

describe("estimateTokens", () => {
  it("handles empty and plain text", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("hello world")).toBeGreaterThan(0);
    expect(heuristicTokens("")).toBe(0);
    expect(heuristicTokens("hello world")).toBeGreaterThan(0);
  });

  it("charges non-English text more than ASCII of the same length", () => {
    expect(heuristicTokens("日本語のテキスト")).toBeGreaterThan(heuristicTokens("abcdefghij"));
  });

  it("estimates one huge line in bounded time", () => {
    // tiktoken's BPE is quadratic on a single 200 KB run: minutes before the
    // text was encoded in chunks. The heuristic path is instant.
    const start = performance.now();
    expect(estimateTokens("x".repeat(200_000))).toBeGreaterThan(0);
    expect(performance.now() - start).toBeLessThan(15_000);
  }, 30_000);
});
