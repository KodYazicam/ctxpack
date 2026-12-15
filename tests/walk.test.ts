import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { walkFiles } from "../src/walk.js";

function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("walkFiles symlinks", () => {
  it("skips a file symlink that leaves the root", () => {
    const outside = temp("ctxpack-outside-");
    writeFileSync(join(outside, "id_rsa"), "OUTSIDE\n");
    const root = temp("ctxpack-root-");
    writeFileSync(join(root, "a.txt"), "inside\n");
    symlinkSync(join(outside, "id_rsa"), join(root, "leak.txt"));
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["a.txt"]);
  });

  it("skips a directory symlink that leaves the root", () => {
    const outside = temp("ctxpack-outside-");
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE\n");
    const root = temp("ctxpack-root-");
    writeFileSync(join(root, "a.txt"), "inside\n");
    symlinkSync(outside, join(root, "linked"));
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["a.txt"]);
  });

  it("keeps a file symlink that stays inside the root", () => {
    const root = temp("ctxpack-root-");
    writeFileSync(join(root, "real.txt"), "inside\n");
    symlinkSync(join(root, "real.txt"), join(root, "alias.txt"));
    expect(walkFiles({ root }).map((file) => file.path).sort()).toEqual(["alias.txt", "real.txt"]);
  });
});

describe("walkFiles truncation", () => {
  it("never splits a UTF-8 character", () => {
    const root = temp("ctxpack-utf8-");
    writeFileSync(join(root, "accented.txt"), `a${"é".repeat(10)}`);
    const [file] = walkFiles({ root, maxFileBytes: 4 });
    expect(file.truncated).toBe(true);
    expect(file.content).toBe("aé");
    expect(file.content).not.toContain("\uFFFD");
  });

  it("only inspects the bytes that fit the cap", () => {
    const root = temp("ctxpack-large-");
    // Text at the start, binary padding after the cap: a full read would
    // classify this as binary and drop it.
    writeFileSync(join(root, "big.txt"), `hello world${"\0".repeat(1024)}`);
    const [file] = walkFiles({ root, maxFileBytes: 11 });
    expect(file.truncated).toBe(true);
    expect(file.content).toBe("hello world");
  });

  it("rejects an invalid maxFileBytes", () => {
    const root = temp("ctxpack-maxbytes-");
    writeFileSync(join(root, "a.txt"), "a");
    expect(() => walkFiles({ root, maxFileBytes: 0 })).toThrow(/maxFileBytes/);
    expect(() => walkFiles({ root, maxFileBytes: -1 })).toThrow(/maxFileBytes/);
    expect(() => walkFiles({ root, maxFileBytes: 1.5 })).toThrow(/maxFileBytes/);
    expect(walkFiles({ root, maxFileBytes: 1 }).length).toBe(1);
  });
});

describe("walkFiles include globs", () => {
  it("matches like gitignore: unanchored without a slash, anchored with one", () => {
    const root = temp("ctxpack-include-");
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "root.ts"), "export const root = 1;\n");
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "src", "deep", "b.ts"), "export const b = 1;\n");
    writeFileSync(join(root, "README.md"), "# demo\n");

    expect(walkFiles({ root, include: ["*.ts"] }).map((file) => file.path)).toEqual([
      "root.ts",
      "src/a.ts",
      "src/deep/b.ts",
    ]);
    expect(walkFiles({ root, include: ["src/**/*.ts"] }).map((file) => file.path)).toEqual([
      "src/a.ts",
      "src/deep/b.ts",
    ]);
    expect(walkFiles({ root, include: ["src/*.ts"] }).map((file) => file.path)).toEqual(["src/a.ts"]);
  });
});
