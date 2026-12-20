import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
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
    // `..` after a missing component still steps back over it, like realpath -m.
    expect(canonicalPath(`${join(dir, "missing")}/../x.md`)).toBe(join(dir, "x.md"));
  });

  it("resolves .. after following a symlink, like the kernel", () => {
    const dir = temp();
    mkdirSync(join(dir, "real", "deep"), { recursive: true });
    symlinkSync(join("real", "deep"), join(dir, "link"));
    // A lexical resolve would collapse link/.. to the root; the kernel follows
    // the link first, so link/.. is the link target's parent.
    expect(canonicalPath(`${join(dir, "link")}/../x.md`)).toBe(join(dir, "real", "x.md"));
    expect(canonicalPath(`${join(dir, "link")}/../../x.md`)).toBe(join(dir, "x.md"));
    // None of the files exists yet, so only the resolved name can match them.
    expect(sameFile(`${join(dir, "link")}/../x.md`, join(dir, "real", "x.md"))).toBe(true);
    expect(sameFile(`${join(dir, "link")}/../x.md`, join(dir, "x.md"))).toBe(false);
  });

  it("resumes resolution after .. steps back over a missing component", () => {
    const dir = temp();
    mkdirSync(join(dir, "real"), { recursive: true });
    symlinkSync("real", join(dir, "link"));
    // Nothing below `missing` is checked, but `..` returns to an existing
    // directory: the link after it is resolved again, like realpath -m.
    expect(canonicalPath(`${join(dir, "missing")}/../link/x.md`)).toBe(
      join(dir, "real", "x.md"),
    );
    expect(sameFile(`${join(dir, "missing")}/../link/x.md`, join(dir, "real", "x.md"))).toBe(
      true,
    );
  });

  it("resets to the root for an absolute link target", () => {
    const dir = temp();
    const elsewhere = temp();
    mkdirSync(join(elsewhere, "deep"), { recursive: true });
    symlinkSync(join(elsewhere, "deep"), join(dir, "link"));
    expect(canonicalPath(`${join(dir, "link")}/../x.md`)).toBe(join(elsewhere, "x.md"));
  });
});
