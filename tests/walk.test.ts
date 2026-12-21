import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { walkFiles, buildTree, type SkippedPath } from "../src/walk.js";
import { compareCodeUnits } from "../src/order.js";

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

  it("skips its own output even when it is reached through a symlink", () => {
    const root = temp("ctxpack-skip-link-");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "data.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "sub", "out.md"), "# previous pack\n");
    symlinkSync("sub", join(root, "link"));

    // The walker reports the real path (sub/out.md); the output was named
    // through the link. Both spellings must be the same file.
    expect(
      walkFiles({ root, skipPaths: [join(root, "link", "out.md")] }).map((file) => file.path),
    ).toEqual(["sub/data.ts"]);

    // And the reverse: the output is the real path, an alias points at it.
    symlinkSync(join("sub", "out.md"), join(root, "alias.md"));
    expect(
      walkFiles({ root, skipPaths: [join(root, "sub", "out.md")] }).map((file) => file.path),
    ).toEqual(["sub/data.ts"]);
  });

  it("skips its own output when the path steps through a link and ..", () => {
    const root = temp("ctxpack-skip-link-dotdot-");
    mkdirSync(join(root, "sub", "deep"), { recursive: true });
    writeFileSync(join(root, "sub", "out.md"), "# previous pack\n");
    writeFileSync(join(root, "keep.txt"), "keep\n");
    symlinkSync(join("sub", "deep"), join(root, "link"));

    // link/.. is sub (the kernel follows the link before stepping to its
    // parent), so this names sub/out.md - the file that must not be packed.
    expect(
      walkFiles({ root, skipPaths: [`${join(root, "link")}/../out.md`] }).map((file) => file.path),
    ).toEqual(["keep.txt"]);
  });

  it("keeps a file symlink that stays inside the root", () => {
    const root = temp("ctxpack-root-");
    writeFileSync(join(root, "real.txt"), "inside\n");
    symlinkSync(join(root, "real.txt"), join(root, "alias.txt"));
    expect(walkFiles({ root }).map((file) => file.path).sort()).toEqual(["alias.txt", "real.txt"]);
  });

  it("resolves .. after a link in a link target like the kernel", () => {
    const root = temp("ctxpack-link-target-dotdot-");
    mkdirSync(join(root, "sub"));
    mkdirSync(join(root, "real", "deep"), { recursive: true });
    writeFileSync(join(root, "real", "file.txt"), "hi\n");
    // sub/link is real/deep, so the `..` that follows it in the target below
    // is applied to real, not to sub.
    symlinkSync(join(root, "real", "deep"), join(root, "sub", "link"));
    symlinkSync("sub/link/../file.txt", join(root, "a.txt"));
    const files = walkFiles({ root });
    expect(files.map((file) => file.path)).toEqual(["a.txt", "real/file.txt"]);
    expect(files.find((file) => file.path === "a.txt")?.realPath).toBe(
      join(root, "real", "file.txt"),
    );
  });

  it("does not pack outside the root when a link target steps through a link and ..", () => {
    const outside = temp("ctxpack-outside-dotdot-");
    mkdirSync(join(outside, "deep"));
    writeFileSync(join(outside, "x"), "OUTSIDE\n");
    const root = temp("ctxpack-root-dotdot-");
    mkdirSync(join(root, "sub"));
    symlinkSync(join(outside, "deep"), join(root, "sub", "link"));
    symlinkSync("sub/link/../x", join(root, "a.txt"));

    // sub/link/../x is outside/x for the kernel: the root guard must see that
    // instead of the lexically collapsed sub/x.
    const skips: SkippedPath[] = [];
    expect(walkFiles({ root, onSkip: (skip) => skips.push(skip) })).toEqual([]);
    expect(skips).toContainEqual({ path: "a.txt", reason: "outside-root" });
  });

  it("packs a directory under its real path when a symlink also points at it", () => {
    const root = temp("ctxpack-dedupe-");
    mkdirSync(join(root, "pkg"));
    writeFileSync(join(root, "pkg", "a.txt"), "a\n");
    // The link sorts before the real directory, so a naive walk would use it.
    symlinkSync(join(root, "pkg"), join(root, "a-link"));
    const first = walkFiles({ root }).map((file) => file.path);
    const second = walkFiles({ root }).map((file) => file.path);
    expect(first).toEqual(["pkg/a.txt"]);
    expect(second).toEqual(first);
  });

  it("packs a directory under its real path when a nested link meets it first", () => {
    const root = temp("ctxpack-dedupe-nested-");
    // `anchor` sorts before `z`, so the depth-first walk reaches z through
    // anchor/link before it reaches the real z directory.
    mkdirSync(join(root, "anchor"));
    mkdirSync(join(root, "z"));
    writeFileSync(join(root, "z", "f.txt"), "f\n");
    symlinkSync(join(root, "z"), join(root, "anchor", "link"));
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["z/f.txt"]);
  });

  it("does not pack a linked directory twice", () => {
    const root = temp("ctxpack-link-twice-");
    mkdirSync(join(root, "src", "real"), { recursive: true });
    writeFileSync(join(root, "src", "real", "f.txt"), "f\n");
    symlinkSync(join(root, "src", "real"), join(root, "alias"));
    symlinkSync(join(root, "src", "real"), join(root, "z-alias"));
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["src/real/f.txt"]);
  });
});

describe("walkFiles skip diagnostics", () => {
  it("reports ignored, binary, and pruned entries once", () => {
    const root = temp("ctxpack-skips-");
    mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(root, "node_modules", "dep", "index.js"), "x\n");
    writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(root, "ignored.txt"), "x\n");
    writeFileSync(join(root, "kept.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "logo.png"), "not really a png\n");
    writeFileSync(join(root, "blob.bin"), "\0\1\2");

    const skips: SkippedPath[] = [];
    const files = walkFiles({ root, onSkip: (skip) => skips.push(skip) });
    expect(files.map((file) => file.path)).toEqual([".gitignore", "kept.ts"]);
    const byPath = new Map(skips.map((skip) => [skip.path, skip]));
    // The pruned directory is one line, not one per descendant.
    expect(byPath.get("node_modules")?.reason).toBe("ignored");
    expect(byPath.get("node_modules")?.pattern).toBe("node_modules/");
    expect(skips.filter((skip) => skip.path.startsWith("node_modules/"))).toEqual([]);
    expect(byPath.get("ignored.txt")?.reason).toBe("ignored");
    expect(byPath.get("ignored.txt")?.pattern).toBe("ignored.txt");
    expect(byPath.get("logo.png")?.reason).toBe("binary");
    expect(byPath.get("blob.bin")?.reason).toBe("binary");
  });

  it("reports filters, output paths, and link skips", () => {
    const outside = temp("ctxpack-skips-outside-");
    writeFileSync(join(outside, "leak.txt"), "x\n");
    const root = temp("ctxpack-skips-links-");
    writeFileSync(join(root, "a.ts"), "a\n");
    writeFileSync(join(root, "b.md"), "b\n");
    writeFileSync(join(root, "out.md"), "# pack\n");
    mkdirSync(join(root, "pkg"));
    writeFileSync(join(root, "pkg", "c.ts"), "c\n");
    symlinkSync(join(root, "pkg"), join(root, "z-loop"));
    symlinkSync(join(outside, "leak.txt"), join(root, "leak.txt"));
    symlinkSync(join(root, "missing.txt"), join(root, "broken.txt"));

    const skips: SkippedPath[] = [];
    walkFiles({
      root,
      include: ["*.ts", "pkg/**"],
      onlyPaths: ["a.ts", "b.md", "pkg/c.ts"],
      skipPaths: [join(root, "out.md")],
      onSkip: (skip) => skips.push(skip),
    });
    const reasons = new Map(skips.map((skip) => [skip.path, skip.reason]));
    expect(reasons.get("out.md")).toBe("skip-path");
    expect(reasons.get("b.md")).toBe("include");
    expect(reasons.get("z-loop")).toBe("seen");
    expect(reasons.get("leak.txt")).toBe("outside-root");
    expect(reasons.get("broken.txt")).toBe("dangling");
  });
});

describe("walkFiles odd names", () => {
  // APFS and NTFS require valid UTF-8 names, so a raw-byte name is POSIX-only.
  const noRawBytes = process.platform === "darwin" || process.platform === "win32";

  it("packs a valid non-ASCII name", () => {
    const root = temp("ctxpack-unicode-names-");
    writeFileSync(join(root, "é.txt"), "e\n");
    writeFileSync(join(root, "日本.txt"), "j\n");
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["é.txt", "日本.txt"]);
  });

  it.skipIf(noRawBytes)("packs a name that is not valid UTF-8 under git's quoted form", () => {
    const root = temp("ctxpack-raw-name-");
    writeFileSync(join(root, "ok.txt"), "ok\n");
    const name = Buffer.from("bad\xffname.txt", "latin1");
    writeFileSync(Buffer.concat([Buffer.from(`${root}/`), name]), "hello\n");

    const skips: SkippedPath[] = [];
    const files = walkFiles({ root, onSkip: (skip) => skips.push(skip) });
    expect(files.map((file) => file.path)).toEqual(['"bad\\377name.txt"', "ok.txt"]);
    expect(skips).toEqual([]);
    // The fs path stays raw bytes so the file is actually readable.
    expect(Buffer.isBuffer(files[0].absPath)).toBe(true);
    expect(files[0].content).toBe("hello\n");
  });

  it.skipIf(noRawBytes)("walks into a directory whose name is not valid UTF-8", () => {
    const root = temp("ctxpack-raw-dir-");
    mkdirSync(join(root, "sub"));
    const dir = Buffer.concat([Buffer.from(`${join(root, "sub")}/`), Buffer.from("d\xff", "latin1")]);
    mkdirSync(dir);
    writeFileSync(Buffer.concat([dir, Buffer.from("/inside.txt")]), "x\n");

    const skips: SkippedPath[] = [];
    const files = walkFiles({ root, onSkip: (skip) => skips.push(skip) });
    expect(files.map((file) => file.path)).toEqual(['sub/"d\\377"/inside.txt']);
    expect(files[0].content).toBe("x\n");
    expect(skips).toEqual([]);
  });

  it.skipIf(noRawBytes)("follows a symlink whose name is not valid UTF-8", () => {
    const root = temp("ctxpack-raw-link-");
    writeFileSync(join(root, "target.txt"), "t\n");
    symlinkSync(
      "target.txt",
      Buffer.concat([Buffer.from(`${root}/`), Buffer.from("l"), Buffer.from([0xfe])]),
    );
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(['"l\\376"', "target.txt"]);
  });

  it.skipIf(noRawBytes)("packs a directory once when a link target is not valid UTF-8", () => {
    const root = temp("ctxpack-raw-link-target-");
    const dir = Buffer.concat([Buffer.from(`${root}/tgt`), Buffer.from([0xff])]);
    mkdirSync(dir);
    writeFileSync(Buffer.concat([dir, Buffer.from("/a.txt")]), "hello\n");
    symlinkSync(Buffer.concat([Buffer.from("tgt"), Buffer.from([0xff])]), join(root, "link"));

    const skips: SkippedPath[] = [];
    const files = walkFiles({ root, onSkip: (skip) => skips.push(skip) });
    // The link resolves to the same raw bytes as the directory, so the second
    // visit is a duplicate, not a second copy of the content.
    expect(files.map((file) => file.path)).toEqual(['"tgt\\377"/a.txt']);
    expect(skips).toEqual([{ path: "link", reason: "seen" }]);
  });

  it.skipIf(noRawBytes)("applies ignore rules to the raw bytes of an invalid name", () => {
    const root = temp("ctxpack-raw-ignore-");
    writeFileSync(join(root, ".gitignore"), "*.log\n");
    const name = Buffer.from("bad\xffname.log", "latin1");
    writeFileSync(Buffer.concat([Buffer.from(`${root}/`), name]), "ignored\n");
    writeFileSync(join(root, "keep.log.txt"), "kept\n");

    const skips: SkippedPath[] = [];
    const files = walkFiles({ root, onSkip: (skip) => skips.push(skip) });
    expect(files.map((file) => file.path)).toEqual([".gitignore", "keep.log.txt"]);
    expect(skips).toEqual([{ path: '"bad\\377name.log"', reason: "ignored", pattern: "*.log" }]);
  });

  it.skipIf(noRawBytes)("matches an ignore line that is not valid UTF-8 as raw bytes", () => {
    const root = temp("ctxpack-raw-ignore-bytes-");
    // A Latin-1 encoded pattern and file name: the line is not valid UTF-8,
    // and a lossy decode of it could never match the file's bytes again.
    writeFileSync(join(root, ".gitignore"), Buffer.from("caf\xe9.txt\n", "latin1"));
    writeFileSync(
      Buffer.concat([Buffer.from(`${root}/`), Buffer.from("caf\xe9.txt", "latin1")]),
      "ignored\n",
    );
    // The UTF-8 spelling is a different byte string, so it stays.
    writeFileSync(join(root, "café.txt"), "kept\n");

    const skips: SkippedPath[] = [];
    const files = walkFiles({ root, onSkip: (skip) => skips.push(skip) });
    expect(files.map((file) => file.path)).toEqual([".gitignore", "café.txt"]);
    expect(skips).toEqual([
      { path: '"caf\\351.txt"', reason: "ignored", pattern: '"caf\\351.txt"' },
    ]);
  });
});

describe("walkFiles ordering", () => {
  it("sorts by code unit, not the runtime locale", () => {
    const root = temp("ctxpack-order-");
    const names = ["A.txt", "a.txt", "a_b.txt", "a-b.txt", "ä.ts", "z.ts"];
    for (const name of names) writeFileSync(join(root, name), "x\n");
    // localeCompare (en) puts a-b.txt before A.txt and ä.ts after z.ts; the
    // code-unit order is the same on every machine and ICU build.
    expect(walkFiles({ root }).map((file) => file.path)).toEqual([
      "A.txt",
      "a-b.txt",
      "a.txt",
      "a_b.txt",
      "z.ts",
      "ä.ts",
    ]);
    expect(compareCodeUnits("a", "a")).toBe(0);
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

  it("ends a truncated file on a complete line when a newline fits", () => {
    const root = temp("ctxpack-lines-");
    writeFileSync(join(root, "lines.txt"), "first line\nsecond line\nthird line\n");
    // 28 bytes end inside the third line; the newline at 22 is in the second half.
    const [file] = walkFiles({ root, maxFileBytes: 28 });
    expect(file.truncated).toBe(true);
    expect(file.content).toBe("first line\nsecond line\n");
  });

  it("keeps the byte cut when a line boundary would cost most of the cap", () => {
    const root = temp("ctxpack-short-first-");
    writeFileSync(join(root, "min.txt"), `a\n${"b".repeat(100)}`);
    // The only newline is at byte 1: cutting there would keep almost nothing.
    const [file] = walkFiles({ root, maxFileBytes: 50 });
    expect(file.content).toBe(`a\n${"b".repeat(48)}`);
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

describe("walkFiles edge cases", () => {
  it("returns nothing for a missing root", () => {
    expect(walkFiles({ root: join(temp("ctxpack-gone-"), "nope") })).toEqual([]);
  });

  it("skips binary extensions and binary contents but keeps empty files", () => {
    const root = temp("ctxpack-binary-");
    writeFileSync(join(root, "image.png"), "not really a png");
    writeFileSync(join(root, "blob.dat"), "text\0binary");
    writeFileSync(join(root, "empty.txt"), "");
    writeFileSync(join(root, "text.txt"), "plain text\n");
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["empty.txt", "text.txt"]);
  });

  it("stops at a symlink loop", () => {
    const root = temp("ctxpack-loop-");
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "dir", "a.txt"), "a\n");
    symlinkSync(join(root, "dir"), join(root, "dir", "self"));
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["dir/a.txt"]);
  });

  it("skips dangling file and directory symlinks", () => {
    const root = temp("ctxpack-dangling-");
    writeFileSync(join(root, "a.txt"), "a\n");
    symlinkSync(join(root, "missing.txt"), join(root, "file-link"));
    symlinkSync(join(root, "missing-dir"), join(root, "dir-link"));
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["a.txt"]);
  });

  it("truncates at a four-byte UTF-8 boundary", () => {
    const root = temp("ctxpack-emoji-");
    writeFileSync(join(root, "emoji.txt"), "a😀b");
    expect(walkFiles({ root, maxFileBytes: 4 })[0].content).toBe("a");
    expect(walkFiles({ root, maxFileBytes: 5 })[0].content).toBe("a😀");
  });

  it("drops a truncated buffer that starts with continuation bytes", () => {
    const root = temp("ctxpack-continuation-");
    writeFileSync(join(root, "cont.txt"), Buffer.from([0x80, 0x80, 0x80, 0x41]));
    const [file] = walkFiles({ root, maxFileBytes: 3 });
    expect(file.truncated).toBe(true);
    expect(file.content).toBe("");
  });

  it("does not split an incomplete sequence at the cap", () => {
    const root = temp("ctxpack-bad-utf8-");
    // 0xff is not a UTF-8 lead byte; the fallback length keeps it whole.
    writeFileSync(join(root, "bad.txt"), Buffer.from([0x61, 0xff, 0x62]));
    // A three-byte lead with only one continuation byte is cut entirely.
    writeFileSync(join(root, "split.txt"), Buffer.from([0xe2, 0x82, 0x62]));
    const files = walkFiles({ root, maxFileBytes: 2 });
    expect(files.find((file) => file.path === "bad.txt")?.content).toBe("a\uFFFD");
    expect(files.find((file) => file.path === "split.txt")?.content).toBe("");
  });
});

describe("walkFiles deep trees", () => {
  it("walks a deep tree in bounded time", () => {
    const root = temp("ctxpack-deep-");
    const dirs = [root];
    let dir = root;
    try {
      for (let i = 0; i < 1000; i += 1) {
        dir = join(dir, "d");
        mkdirSync(dir);
        dirs.push(dir);
      }
      writeFileSync(join(dir, "leaf.txt"), "leaf\n");
      const start = performance.now();
      // No ignore rules: the bound measures path resolution, the thing that
      // was cubic, not the per-rule matching cost (which grows with depth on
      // its own and made this a wall-clock flake on a loaded machine).
      const files = walkFiles({ root, defaultIgnores: false, allowSecretFiles: true });
      expect(files).toHaveLength(1);
      expect(files[0].path.endsWith("leaf.txt")).toBe(true);
      // Resolving the full path of every directory was cubic: minutes here.
      expect(performance.now() - start).toBeLessThan(20_000);
    } finally {
      rmSync(join(dir, "leaf.txt"), { force: true });
      // Remove the chain level by level: recursive rm overflows the stack.
      for (const d of dirs.reverse()) {
        try {
          rmdirSync(d);
        } catch {
          // already gone
        }
      }
    }
  }, 30_000);
});

describe("walkFiles ignore files", () => {
  it("skips a .gitignore that is a directory at the root and nested", () => {
    const root = temp("ctxpack-ignore-dir-");
    writeFileSync(join(root, "a.txt"), "inside\n");
    mkdirSync(join(root, ".gitignore"));
    mkdirSync(join(root, "pkg"));
    mkdirSync(join(root, "pkg", ".gitignore"));
    writeFileSync(join(root, "pkg", "b.txt"), "inside\n");
    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["a.txt", "pkg/b.txt"]);
  });

  it("never packs .git, even when a negation would re-include it", () => {
    const root = temp("ctxpack-dotgit-");
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "[core]\n");
    mkdirSync(join(root, ".git", "objects"));
    writeFileSync(join(root, ".git", "objects", "blob"), "binary\n");
    writeFileSync(join(root, "a.txt"), "inside\n");
    expect(walkFiles({ root, extraIgnore: ["!**"] }).map((file) => file.path)).toEqual(["a.txt"]);
    expect(walkFiles({ root, include: [".git/**"] }).map((file) => file.path)).toEqual([]);
  });

  it("never packs a symlink whose target is inside .git", () => {
    const root = temp("ctxpack-dotgit-link-");
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, ".git", "config"), "[core]\n");
    writeFileSync(join(root, ".git", "hooks", "pre-commit.sample"), "#!/bin/sh\n");
    mkdirSync(join(root, "pkg", ".git"), { recursive: true });
    writeFileSync(join(root, "pkg", ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(root, "a.txt"), "inside\n");
    symlinkSync(".git", join(root, "gitdir"));
    symlinkSync(".git/hooks", join(root, "hooks-link"));
    symlinkSync(".git/config", join(root, "config-link"));
    symlinkSync("pkg/.git", join(root, "nested"));

    expect(walkFiles({ root }).map((file) => file.path)).toEqual(["a.txt"]);
    // A root below .git is an explicit request, not something to guard.
    expect(
      walkFiles({ root: join(root, ".git") })
        .map((file) => file.path)
        .sort(),
    ).toEqual(["config", "hooks/pre-commit.sample"]);
  });
});

describe("walkFiles ignore precedence", () => {
  it("evaluates --ignore after nested .gitignore rules", () => {
    const root = temp("ctxpack-precedence-");
    mkdirSync(join(root, "pkg"));
    writeFileSync(join(root, "pkg", ".gitignore"), "!generated.ts\n");
    writeFileSync(join(root, "pkg", "generated.ts"), "export const generated = 1;\n");
    writeFileSync(join(root, "pkg", "keep.ts"), "export const keep = 1;\n");
    const paths = walkFiles({ root, extraIgnore: ["pkg/generated.ts"] }).map((file) => file.path);
    expect(paths).not.toContain("pkg/generated.ts");
    expect(paths).toContain("pkg/keep.ts");
  });

  it("still lets a nested .gitignore override the root .gitignore", () => {
    const root = temp("ctxpack-precedence-");
    writeFileSync(join(root, ".gitignore"), "*.log\n");
    mkdirSync(join(root, "pkg"));
    writeFileSync(join(root, "pkg", ".gitignore"), "!keep.log\n");
    writeFileSync(join(root, "pkg", "keep.log"), "x\n");
    writeFileSync(join(root, "app.log"), "x\n");
    const paths = walkFiles({ root }).map((file) => file.path);
    expect(paths).toContain("pkg/keep.log");
    expect(paths).not.toContain("app.log");
  });

  it("honours a negated --ignore glob", () => {
    const root = temp("ctxpack-precedence-");
    writeFileSync(join(root, ".gitignore"), "*.log\n");
    writeFileSync(join(root, "keep.log"), "x\n");
    writeFileSync(join(root, "drop.log"), "x\n");
    const paths = walkFiles({ root, extraIgnore: ["!keep.log"] }).map((file) => file.path);
    expect(paths).toContain("keep.log");
    expect(paths).not.toContain("drop.log");
  });
});

describe("walkFiles default ignores", () => {
  it("can disable the built-in list without disabling .gitignore", () => {
    const root = temp("ctxpack-defaults-");
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist", "bundle.js"), "export const bundled = 1;\n");
    writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(root, "ignored.txt"), "x\n");
    writeFileSync(join(root, ".env"), "SECRET=1\n");

    const withDefaults = walkFiles({ root, include: ["dist/**"] }).map((file) => file.path);
    expect(withDefaults).toEqual([]);

    const withoutDefaults = walkFiles({
      root,
      include: ["dist/**"],
      defaultIgnores: false,
    }).map((file) => file.path);
    expect(withoutDefaults).toEqual(["dist/bundle.js"]);

    // --no-default-ignores does not turn off the project's .gitignore.
    const projectRules = walkFiles({
      root,
      include: ["ignored.txt", ".env"],
      defaultIgnores: false,
    }).map((file) => file.path);
    expect(projectRules).toEqual([".env"]);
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

  it("honours ! in include globs, last match wins", () => {
    const root = temp("ctxpack-include-negation-");
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "a.md"), "a\n");
    writeFileSync(join(root, "docs", "b.md"), "b\n");
    writeFileSync(join(root, "README.md"), "# demo\n");
    expect(
      walkFiles({ root, include: ["docs/**", "!docs/a.md"] }).map((file) => file.path),
    ).toEqual(["docs/b.md"]);
    expect(walkFiles({ root, include: ["!*.md"] })).toEqual([]);
    expect(
      walkFiles({ root, include: ["!docs/**", "docs/a.md"] }).map((file) => file.path),
    ).toEqual(["docs/a.md"]);
  });
});

describe("walkFiles onlyPaths", () => {
  it("matches exact paths, not globs, after normalizing ./ and separators", () => {
    const root = temp("ctxpack-only-");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "a\n");
    writeFileSync(join(root, "src", "b.ts"), "b\n");

    expect(walkFiles({ root, onlyPaths: ["./src/a.ts"] }).map((file) => file.path)).toEqual([
      "src/a.ts",
    ]);
    // A listed path is literal: [ab] is a file name here, not a class.
    expect(walkFiles({ root, onlyPaths: ["src/[ab].ts"] })).toEqual([]);
    // An explicit empty filter keeps nothing.
    expect(walkFiles({ root, onlyPaths: [] })).toEqual([]);
  });
});

describe("walkFiles deep trees", () => {
  it("walks a directory nested deeper than the call stack", () => {
    const root = temp("ctxpack-deep-");
    let dir = root;
    let depth = 0;
    // A Linux PATH_MAX allows a few thousand single-character levels, deeper
    // than the JS call stack a recursive walk needs. Another platform hits its
    // own path limit first, where the case cannot exist.
    while (depth < 2000) {
      const next = join(dir, "a");
      try {
        mkdirSync(next);
      } catch {
        break;
      }
      dir = next;
      depth += 1;
    }
    if (depth < 1500) return;
    writeFileSync(join(dir, "deep.txt"), "deep\n");
    // The built-in ignore list is off: matching it against a path this deep
    // is quadratic and would dominate the test, and it has nothing to do with
    // the walk's depth handling.
    const files = walkFiles({ root, defaultIgnores: false });
    expect(files.map((file) => file.path.split("/").length)).toEqual([depth + 1]);
  }, 120_000);

  it("renders a tree deeper than the call stack", () => {
    // No filesystem involved: the tree renderer itself must not recurse per
    // level, because the walker can hand it a path that deep.
    const path = Array.from({ length: 5000 }, () => "a").join("/");
    expect(buildTree([path]).split("\n")).toHaveLength(5000);
  });
});

describe("walkFiles root errors", () => {
  it("throws when the root itself cannot be read", () => {
    const dir = temp("ctxpack-root-file-");
    const file = join(dir, "not-a-dir.txt");
    writeFileSync(file, "x\n");
    // A missing root has always returned nothing (the caller may probe); an
    // existing root that cannot be read must not look like an empty project.
    expect(() => walkFiles({ root: file })).toThrow(/cannot read root directory/);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still skips an unreadable subdirectory",
    () => {
      const root = temp("ctxpack-root-locked-");
      mkdirSync(join(root, "locked"));
      writeFileSync(join(root, "locked", "x.txt"), "x\n");
      writeFileSync(join(root, "keep.txt"), "keep\n");
      chmodSync(join(root, "locked"), 0o000);
      try {
        const skips: SkippedPath[] = [];
        const files = walkFiles({ root, onSkip: (skip) => skips.push(skip) });
        expect(files.map((file) => file.path)).toEqual(["keep.txt"]);
        expect(skips.find((skip) => skip.path === "locked")?.reason).toBe("unreadable");
      } finally {
        chmodSync(join(root, "locked"), 0o755);
      }
    },
  );
});
