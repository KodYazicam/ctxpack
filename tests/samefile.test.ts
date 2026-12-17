import { linkSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalPath, sameFile } from "../src/samefile.js";

function temp(): string {
  return mkdtempSync(join(tmpdir(), "ctxpack-samefile-"));
}

describe("sameFile", () => {
  it("compares the resolved path, not the spelling", () => {
    const dir = temp();
    expect(sameFile(join(dir, "a.md"), join(dir, ".", "a.md"))).toBe(true);
    expect(sameFile(join(dir, "a.md"), "a.md")).toBe(false);
    expect(sameFile(join(dir, "a.md"), join(dir, "b.md"))).toBe(false);
  });

  it("sees through a symlink, dangling or not", () => {
    const dir = temp();
    const target = join(dir, "real.md");
    const link = join(dir, "link.md");
    symlinkSync("real.md", link);
    // Dangling: the target does not exist yet, and it is still the same file.
    expect(sameFile(link, target)).toBe(true);
    writeFileSync(target, "pack\n");
    expect(sameFile(link, target)).toBe(true);
    expect(sameFile(target, link)).toBe(true);
    // A chain is followed to its end.
    const second = join(dir, "second.md");
    symlinkSync("link.md", second);
    expect(sameFile(second, target)).toBe(true);
  });

  it("treats two names of one inode as the same file", () => {
    const dir = temp();
    const original = join(dir, "original.md");
    const hard = join(dir, "hard.md");
    writeFileSync(original, "pack\n");
    linkSync(original, hard);
    expect(sameFile(original, hard)).toBe(true);
  });

  it("terminates on a symlink loop", () => {
    const dir = temp();
    const a = join(dir, "a");
    const b = join(dir, "b");
    symlinkSync("b", a);
    symlinkSync("a", b);
    expect(sameFile(a, b)).toBe(false);
  });

  it("keeps the tail of a path whose parent does not exist", () => {
    const dir = temp();
    expect(canonicalPath(join(dir, "missing", "deeper", "x.md"))).toBe(
      join(dir, "missing", "deeper", "x.md"),
    );
    // A link in an existing parent is still resolved when its target is missing.
    symlinkSync("real.md", join(dir, "link.md"));
    expect(canonicalPath(join(dir, "link.md"))).toBe(join(dir, "real.md"));
  });
});
