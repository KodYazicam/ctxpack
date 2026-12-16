import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { pack, splitPack, type OutputFormat } from "../src/pack.js";

/**
 * The packing contract, checked on seeded random repositories instead of one
 * hand-written tree: whatever the ranking drops, a pack must be internally
 * consistent and stay inside its budget. A failure prints the seed, so it is
 * reproducible.
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = [
  "README.md",
  "package.json",
  "src/index.ts",
  "src/util.ts",
  "lib/helper.js",
  "docs/guide.md",
  "tests/pack.test.ts",
  "assets/logo.svg",
  "data/config.yaml",
  ".env",
  "id_rsa",
  "deep/a/b/c/module.ts",
  "deep/a/b/notes.md",
  "empty.txt",
];

const EXTENSIONS = [".ts", ".md", ".json", ".txt", ".yaml"];

function makeRoot(seed: number): string {
  const rand = mulberry32(seed);
  const root = mkdtempSync(join(tmpdir(), `ctxpack-invariant-${seed}-`));
  const count = 6 + Math.floor(rand() * 10);
  for (let i = 0; i < count; i += 1) {
    const name = NAMES[Math.floor(rand() * NAMES.length)];
    // A name that already has an extension is used as-is; else add one so the
    // ranking sees a realistic mix.
    const path = name.includes(".") ? name : `${name}${EXTENSIONS[Math.floor(rand() * EXTENSIONS.length)]}`;
    const abs = join(root, path);
    mkdirSync(dirname(abs), { recursive: true });
    const lines = Math.floor(rand() * 40);
    const body = Array.from({ length: lines }, (_, line) => `line ${line} of ${path} ${"x".repeat(Math.floor(rand() * 30))}`).join("\n");
    writeFileSync(abs, body);
  }
  // Always present, so the secret-file filter is always exercised.
  writeFileSync(join(root, ".env"), "API_KEY=hunter2hunter2\n");
  return root;
}

const FORMATS: OutputFormat[] = ["markdown", "xml", "json"];

function fileTagCount(output: string): number {
  return output.split("<file ").length - 1;
}

describe("pack invariants on seeded repositories", () => {
  for (let seed = 1; seed <= 5; seed += 1) {
    it(`holds for seed ${seed}`, () => {
      const root = makeRoot(seed);
      // What an empty pack costs per format: the intro and attribution, with
      // no header. Below this floor there is nothing left to trim.
      const floors = new Map(
        FORMATS.map((format) => [
          format,
          pack({ root, maxTokens: 1_000_000, format, onlyPaths: [] }).tokens,
        ]),
      );

      for (const maxTokens of [10, 50, 120, 400, 2000]) {
        for (const format of FORMATS) {
          const where = `seed=${seed} maxTokens=${maxTokens} format=${format}`;
          const result = pack({ root, maxTokens, format });

          // The budget holds once the non-trimmable intro fits.
          const floor = floors.get(format) as number;
          if (maxTokens >= floor) expect(result.tokens, where).toBeLessThanOrEqual(maxTokens);

          // Every candidate lands in exactly one bucket, and only decided
          // files are in the pack.
          expect(result.files.every((file) => file.kept), where).toBe(true);
          expect(result.dropped.every((file) => !file.kept), where).toBe(true);
          const paths = new Set([...result.files, ...result.dropped].map((file) => file.path));
          expect(paths.size, where).toBe(result.files.length + result.dropped.length);
          expect([...paths].some((path) => path === ".env" || path === "id_rsa"), where).toBe(false);

          // The rendered document is consistent with the kept list.
          if (format === "json") {
            const parsed = JSON.parse(result.output) as {
              files: Array<{ path: string; content: string }>;
            };
            expect(parsed.files.map((file) => file.path), where).toEqual(
              result.files.map((file) => file.path),
            );
          } else if (format === "xml") {
            expect(result.output.startsWith("<context "), where).toBe(true);
            expect(fileTagCount(result.output), where).toBe(result.files.length);
            expect(result.output.split("</file>").length - 1, where).toBe(result.files.length);
          } else {
            for (const file of result.files) {
              expect(result.output.includes(file.content.trimEnd()), where).toBe(true);
            }
          }
          for (const file of result.files) {
            expect(result.output.includes(file.path), where).toBe(true);
          }

          // Splitting keeps every file once, in order, and each part fits
          // (a single oversized file gets a part of its own by contract).
          const parts = splitPack(result.files, { root, maxTokens: Math.max(1, Math.ceil(maxTokens / 2)), format });
          expect(parts.flatMap((part) => part.files.map((file) => file.path)), where).toEqual(
            result.files.map((file) => file.path),
          );
          expect(parts.map((part) => part.index), where).toEqual(parts.map((_, index) => index + 1));
          for (const part of parts) {
            if (part.files.length > 1) {
              expect(part.tokens, `${where} part=${part.index}`).toBeLessThanOrEqual(
                Math.max(1, Math.ceil(maxTokens / 2)),
              );
            }
          }
        }
      }
    });
  }

  it("returns one empty part when there is nothing to split", () => {
    const parts = splitPack([], { root: tmpdir(), maxTokens: 100 });
    expect(parts).toHaveLength(1);
    expect(parts[0].index).toBe(1);
    expect(parts[0].files).toEqual([]);
  });

  it("keeps a single file that cannot fit alone in its own part", () => {
    const root = makeRoot(42);
    const result = pack({ root, maxTokens: 1_000_000 });
    const huge = result.files.reduce((best, file) => (file.tokens > best.tokens ? file : best));
    const parts = splitPack([huge], { root, maxTokens: 1 });
    expect(parts).toHaveLength(1);
    expect(parts[0].files).toEqual([huge]);
    expect(parts[0].tokens).toBeGreaterThan(1);
  });
});
