import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isExcluded, isIgnored, loadAncestorIgnoreRules, loadIgnoreRules, loadNestedIgnore, toRelative } from "../src/gitignore.js";

function rulesFrom(gitignore: string): ReturnType<typeof loadIgnoreRules> {
  const dir = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-"));
  writeFileSync(join(dir, ".gitignore"), gitignore);
  return loadIgnoreRules(dir);
}

describe("gitignore glob compilation", () => {
  it("treats regex metacharacters as literal filename characters", () => {
    const rules = rulesFrom("a+b.txt\n");
    expect(isIgnored("a+b.txt", rules, false)).toBe(true);
    expect(isIgnored("aab.txt", rules, false)).toBe(false);
  });

  it("keeps *, **, and ? as glob operators", () => {
    const rules = rulesFrom("*.log\nbuild/**\nfile?.txt\n");
    expect(isIgnored("app.log", rules, false)).toBe(true);
    expect(isIgnored("nested/app.log", rules, false)).toBe(true);
    expect(isIgnored("build/a/b.js", rules, true)).toBe(true);
    expect(isIgnored("file1.txt", rules, false)).toBe(true);
    expect(isIgnored("file10.txt", rules, false)).toBe(false);
  });

  it("supports anchored rules", () => {
    const rules = rulesFrom("/root-only.txt\n");
    expect(isIgnored("root-only.txt", rules, false)).toBe(true);
    expect(isIgnored("pkg/root-only.txt", rules, false)).toBe(false);
  });

  it("loads nested rules and computes relative paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-"));
    writeFileSync(join(dir, ".gitignore"), "generated.ts\n");
    const nested = loadNestedIgnore(dir, ".");
    expect(isIgnored("generated.ts", nested, false)).toBe(true);
    expect(toRelative(dir, join(dir, "src", "index.ts"))).toBe("src/index.ts");
    expect(toRelative(dir, dir)).toBe(".");
  });

  it("ignores oversized patterns", () => {
    const rules = rulesFrom(`${"a".repeat(5000)}\n`);
    expect(isIgnored("anything.txt", rules, false)).toBe(false);
  });

  it("anchors patterns that contain a slash, like git", () => {
    const rules = rulesFrom("docs/*.md\n*.log\n");
    expect(isIgnored("docs/a.md", rules, false)).toBe(true);
    expect(isIgnored("pkg/docs/a.md", rules, false)).toBe(false);
    expect(isIgnored("pkg/a.log", rules, false)).toBe(true);
  });

  it("matches git for reversed ranges and a dangling escape", () => {
    // git tests the range start as a literal, then the reversed range itself
    // matches nothing: [z-a] is z, not a-z.
    const range = rulesFrom("[z-a].txt\n");
    expect(isIgnored("z.txt", range, false)).toBe(true);
    expect(isIgnored("a.txt", range, false)).toBe(false);
    expect(isIgnored("m.txt", range, false)).toBe(false);

    // A trailing backslash escapes nothing, and git aborts the pattern.
    const dangling = rulesFrom("x\\\n");
    expect(isIgnored("x\\", dangling, false)).toBe(false);
    expect(isIgnored("x", dangling, false)).toBe(false);
  });

  it("does not crash on a posix class named after an inherited object member", () => {
    const rules = rulesFrom("[[:constructor:]]\n[[:__proto__:]]\n");
    expect(isIgnored("a.txt", rules, false)).toBe(false);
  });

  it("applies directory-only rules to directories, not same-named files", () => {
    const rules = rulesFrom("dist/\n");
    expect(isIgnored("dist", rules, true)).toBe(true);
    expect(isIgnored("dist", rules, false)).toBe(false);
    expect(isIgnored("dist/app.js", rules, false)).toBe(true);
    expect(isIgnored("pkg/dist/app.js", rules, false)).toBe(true);
    expect(isIgnored("pkg/dist", rules, false)).toBe(false);
    expect(isIgnored("pkg/dist", rules, true)).toBe(true);
  });

  it("keeps nested rules scoped to their own directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-"));
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "pkg", ".gitignore"), "generated.ts\n");
    const nested = loadNestedIgnore(join(dir, "pkg"), "pkg");
    expect(isIgnored("pkg/generated.ts", nested, false)).toBe(true);
    expect(isIgnored("pkg/deep/generated.ts", nested, false)).toBe(true);
    expect(isIgnored("other/generated.ts", nested, false)).toBe(false);
  });
});

describe("gitignore escapes, globstar placement, and character classes", () => {
  it("treats escaped ! and # as literal file names", () => {
    const rules = rulesFrom("\\!important.txt\n\\#notes.md\n");
    expect(isIgnored("!important.txt", rules, false)).toBe(true);
    expect(isIgnored("important.txt", rules, false)).toBe(false);
    expect(isIgnored("#notes.md", rules, false)).toBe(true);
    expect(isIgnored("notes.md", rules, false)).toBe(false);
  });

  it("treats escaped wildcards and trailing spaces literally", () => {
    const rules = rulesFrom("\\*literal.txt\ntrailing\\ \n");
    expect(isIgnored("*literal.txt", rules, false)).toBe(true);
    expect(isIgnored("xliteral.txt", rules, false)).toBe(false);
    expect(isIgnored("trailing ", rules, false)).toBe(true);
    expect(isIgnored("trailing", rules, false)).toBe(false);
    // Unescaped trailing spaces are padding and are stripped.
    const padded = rulesFrom("plain.txt   \n");
    expect(isIgnored("plain.txt", padded, false)).toBe(true);
    expect(isIgnored("plain.txt   ", padded, false)).toBe(false);
  });

  it("only treats ** as a globstar when it is a whole segment", () => {
    const rules = rulesFrom("a**b.txt\n");
    expect(isIgnored("axb.txt", rules, false)).toBe(true);
    expect(isIgnored("ab.txt", rules, false)).toBe(true);
    expect(isIgnored("a/b.txt", rules, false)).toBe(false);

    const middle = rulesFrom("foo/**/bar.ts\n");
    expect(isIgnored("foo/bar.ts", middle, false)).toBe(true);
    expect(isIgnored("foo/a/b/bar.ts", middle, false)).toBe(true);
  });

  it("does not hide a file that shares a trailing /** directory name", () => {
    const rules = rulesFrom("abc/**\n");
    // `abc/**` matches everything inside abc, not abc itself (git check-ignore
    // keeps the directory), so a negation below abc can still apply.
    expect(isIgnored("abc", rules, false)).toBe(false);
    expect(isIgnored("abc", rules, true)).toBe(false);
    expect(isIgnored("abc/x.ts", rules, false)).toBe(true);
  });

  it("supports character classes", () => {
    const rules = rulesFrom("file[0-9].txt\n[!a]bc.txt\n");
    expect(isIgnored("file1.txt", rules, false)).toBe(true);
    expect(isIgnored("file9.txt", rules, false)).toBe(true);
    expect(isIgnored("filea.txt", rules, false)).toBe(false);
    expect(isIgnored("xbc.txt", rules, false)).toBe(true);
    expect(isIgnored("abc.txt", rules, false)).toBe(false);
  });

  it("supports POSIX character classes", () => {
    const rules = rulesFrom("[[:digit:]].txt\n[[:alpha:]_].md\n[![:space:]].log\n");
    expect(isIgnored("1.txt", rules, false)).toBe(true);
    expect(isIgnored("a.txt", rules, false)).toBe(false);
    expect(isIgnored("a.md", rules, false)).toBe(true);
    expect(isIgnored("_.md", rules, false)).toBe(true);
    expect(isIgnored("1.md", rules, false)).toBe(false);
    expect(isIgnored("x.log", rules, false)).toBe(true);
    expect(isIgnored(" .log", rules, false)).toBe(false);
    // An unknown POSIX class is malformed in git's wildmatch: the pattern
    // matches nothing instead of falling back to a literal `[`.
    expect(isIgnored("x.txt", rulesFrom("[[:nope:]].txt\n"), false)).toBe(false);
  });

  it("handles escaped characters inside a class", () => {
    const member = rulesFrom("[a\\-z].txt\n");
    expect(isIgnored("-.txt", member, false)).toBe(true);
    expect(isIgnored("m.txt", member, false)).toBe(false);

    // The range end may be escaped too: [a-\z] is the range a..z.
    const rangeEnd = rulesFrom("[a-\\z].txt\n");
    expect(isIgnored("m.txt", rangeEnd, false)).toBe(true);
    expect(isIgnored("1.txt", rangeEnd, false)).toBe(false);

    const bracket = rulesFrom("[a\\]].txt\n");
    expect(isIgnored("a.txt", bracket, false)).toBe(true);
    expect(isIgnored("].txt", bracket, false)).toBe(true);
    expect(isIgnored("b.txt", bracket, false)).toBe(false);
  });

  it("matches UTF-8 paths byte by byte, like git", () => {
    // `?` consumes one byte: é is two bytes, 日 is three, 😀 is four.
    const question = rulesFrom("?.txt\n");
    expect(isIgnored("a.txt", question, false)).toBe(true);
    expect(isIgnored("é.txt", question, false)).toBe(false);
    expect(isIgnored("日.txt", question, false)).toBe(false);
    expect(isIgnored("😀.txt", question, false)).toBe(false);
    const two = rulesFrom("??.txt\n");
    expect(isIgnored("é.txt", two, false)).toBe(true);
    const three = rulesFrom("???.txt\n");
    expect(isIgnored("é.txt", three, false)).toBe(false);
    expect(isIgnored("日.txt", three, false)).toBe(true);
    const four = rulesFrom("????.txt\n");
    expect(isIgnored("日.txt", four, false)).toBe(false);
    expect(isIgnored("😀.txt", four, false)).toBe(true);

    // A class holds the bytes written between the brackets, so [é] matches
    // one byte of é, not the whole character; two classes match it.
    const one = rulesFrom("[é].md\n");
    expect(isIgnored("é.md", one, false)).toBe(false);
    const pair = rulesFrom("[é][é].md\n");
    expect(isIgnored("é.md", pair, false)).toBe(true);

    // A literal multi-byte character is just its byte sequence.
    const literal = rulesFrom("é.md\n");
    expect(isIgnored("é.md", literal, false)).toBe(true);
    expect(isIgnored("e.md", literal, false)).toBe(false);
  });

  it("matches nothing for unterminated and edge-case character classes", () => {
    // git's wildmatch aborts a malformed bracket expression, so `file[abc.txt`
    // is not a literal pattern: it matches no path at all.
    const rules = rulesFrom("file[abc.txt\n[a-]x.txt\n");
    expect(isIgnored("file[abc.txt", rules, false)).toBe(false);
    expect(isIgnored("filea.txt", rules, false)).toBe(false);
    expect(isIgnored("ax.txt", rules, false)).toBe(true);
    expect(isIgnored("-x.txt", rules, false)).toBe(true);
    expect(isIgnored("bx.txt", rules, false)).toBe(false);
  });

  it("matches a leading globstar at the root and at any depth", () => {
    const rules = rulesFrom("**/x\n");
    expect(isIgnored("x", rules, false)).toBe(true);
    expect(isIgnored("a/x", rules, false)).toBe(true);
    expect(isIgnored("a/b/x", rules, false)).toBe(true);
    expect(isIgnored("a/xy", rules, false)).toBe(false);
  });

  it("strips exactly one trailing CR per line, like git", () => {
    const crlf = rulesFrom("a.txt\r\nb.txt\r");
    expect(isIgnored("a.txt", crlf, false)).toBe(true);
    expect(isIgnored("b.txt", crlf, false)).toBe(true);
    // A CR before a trailing space is not at the end of the line: the space is
    // trimmed first, so the CR stays part of the pattern.
    const crBeforeSpace = rulesFrom("c.txt\r \n");
    expect(isIgnored("c.txt\r", crBeforeSpace, false)).toBe(true);
    expect(isIgnored("c.txt", crBeforeSpace, false)).toBe(false);
    // Two CRs at the end: only the last one is stripped.
    const double = rulesFrom("d.txt\r\r\n");
    expect(isIgnored("d.txt\r", double, false)).toBe(true);
    expect(isIgnored("d.txt", double, false)).toBe(false);
  });

  it("strips a UTF-8 BOM from .gitignore", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-"));
    writeFileSync(join(dir, ".gitignore"), "\uFEFFfoo.txt\n");
    expect(isIgnored("foo.txt", loadIgnoreRules(dir), false)).toBe(true);
  });

  it("does not re-include children of a negated directory", () => {
    const rules = rulesFrom("*.log\n!logs/\n");
    expect(isIgnored("logs", rules, true)).toBe(false);
    expect(isIgnored("logs/app.log", rules, false)).toBe(true);
    expect(isIgnored("logs/deep/app.log", rules, false)).toBe(true);
  });

  it("lets a negated globstar re-include everything under it", () => {
    const rules = rulesFrom("*.log\n!logs/**\n");
    expect(isIgnored("logs/app.log", rules, false)).toBe(false);
    expect(isIgnored("logs/deep/app.log", rules, false)).toBe(false);
  });

  it("only unignores the exact path a negation matches", () => {
    const rules = rulesFrom("*.tmp\n!keep.tmp\n");
    expect(isIgnored("a.tmp", rules, false)).toBe(true);
    expect(isIgnored("keep.tmp", rules, false)).toBe(false);
    expect(isIgnored("sub/keep.tmp", rules, false)).toBe(false);
  });

  it("does not backtrack exponentially on repeated globstars", () => {
    const rules = rulesFrom(`${"**/".repeat(6)}x\n`);
    const path = `${"a/".repeat(56)}b`;
    const start = performance.now();
    expect(isIgnored(path, rules, false)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("judges a path on its own segments once ancestors were pruned", () => {
    // The walker never descends into `cache` before `!cache/` un-ignores it,
    // so the positive rule must not exclude its children a second time.
    const unignored = rulesFrom("cache\n!cache/\n");
    expect(isExcluded("cache", unignored, true)).toBe(false);
    expect(isExcluded("cache/b.txt", unignored, false)).toBe(false);

    // `foo/**` does not cover `foo` itself, so a negation below it can match.
    const globstar = rulesFrom("foo/**\n!important.tmp\n");
    expect(isExcluded("foo", globstar, true)).toBe(false);
    expect(isExcluded("foo/important.tmp", globstar, false)).toBe(false);
    expect(isExcluded("foo/other.tmp", globstar, false)).toBe(true);
  });

  it("never matches a file with a directory-only globstar", () => {
    const fooOnly = rulesFrom("foo/**/\n");
    expect(isExcluded("foo", fooOnly, true)).toBe(false);
    expect(isExcluded("foo/sub", fooOnly, true)).toBe(true);
    expect(isExcluded("foo/a.txt", fooOnly, false)).toBe(false);
    // A directory-only rule matches directories, not files: `foo/sub` is
    // pruned while walking, so the file below it is never judged.
    expect(isExcluded("foo/sub/a.txt", fooOnly, false)).toBe(false);
    // The one-shot query keeps git check-ignore's prefix answer.
    expect(isIgnored("foo/sub/a.txt", fooOnly, false)).toBe(true);

    // Once a negation un-ignores `foo/sub`, git traverses it and the
    // directory-only globstar no longer applies to the files inside.
    const unignored = rulesFrom("foo/**/\n!foo/sub/\n");
    expect(isExcluded("foo/sub", unignored, true)).toBe(false);
    expect(isExcluded("foo/sub/a.txt", unignored, false)).toBe(false);

    const anyDir = rulesFrom("**/\n");
    expect(isExcluded("a.txt", anyDir, false)).toBe(false);
    expect(isExcluded("dir", anyDir, true)).toBe(true);
  });

  it("keeps a slash inside a bracket expression in one segment", () => {
    // git's wildmatch lets `[a/b]` match `a` or `b`, so the pattern is anchored
    // but still matches a.txt / b.txt at the root.
    const rules = rulesFrom("[a/b].txt\n");
    expect(isIgnored("a.txt", rules, false)).toBe(true);
    expect(isIgnored("b.txt", rules, false)).toBe(true);
    expect(isIgnored("sub/a.txt", rules, false)).toBe(false);
    expect(isIgnored("[a/b].txt", rules, false)).toBe(false);
  });

  it("treats an escaped slash as a separator, and a following globstar as non-empty", () => {
    // git's wildmatch special-cases `**\/` as a globstar boundary, but the
    // separator still has to match, so zero components never qualify.
    const rules = rulesFrom("**\\/x\n");
    expect(isIgnored("x", rules, false)).toBe(false);
    expect(isIgnored("a/x", rules, false)).toBe(true);
    expect(isIgnored("a/b/x", rules, false)).toBe(true);
  });

  it("applies a trailing /**/ only to directories below the prefix", () => {
    const rules = rulesFrom("a/**/\n");
    // git ignores a/b (a directory) but not a itself or files directly in a.
    expect(isExcluded("a", rules, true)).toBe(false);
    expect(isExcluded("a/b.txt", rules, false)).toBe(false);
    expect(isExcluded("a/b", rules, true)).toBe(true);
    // a/b is pruned, so the file below it is never judged; a one-shot query
    // still reports the prefix match.
    expect(isExcluded("a/b/c.txt", rules, false)).toBe(false);
    expect(isIgnored("a/b.txt", rules, false)).toBe(false);
    expect(isIgnored("a/b/x.txt", rules, false)).toBe(true);

    // If a negation un-ignores a/b, git traverses it and keeps the file.
    const unignored = rulesFrom("a/**/\n!a/b/\n");
    expect(isExcluded("a/b", unignored, true)).toBe(false);
    expect(isExcluded("a/b/c.txt", unignored, false)).toBe(false);
  });
});

describe("in-tree ignore files are read only when they are regular files", () => {
  // git opens a .gitignore with O_NOFOLLOW: a symlink, even one that points at
  // a file inside the tree, contributes no rules. Following it would let a
  // checked-out repository steer the pack with a file outside it.
  it("does not read a symlinked root .gitignore", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-link-"));
    writeFileSync(join(dir, "real-ignore"), "secret.txt\n");
    symlinkSync("real-ignore", join(dir, ".gitignore"));
    const rules = loadIgnoreRules(dir);
    expect(isIgnored("secret.txt", rules, false)).toBe(false);
    // Only the .gitignore is skipped: the built-in defaults still apply.
    expect(isIgnored("node_modules", rules, true)).toBe(true);
  });

  it("does not read a symlinked nested .gitignore", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-link-"));
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "real-ignore"), "generated.ts\n");
    symlinkSync("../real-ignore", join(dir, "pkg", ".gitignore"));
    expect(isIgnored("pkg/generated.ts", loadNestedIgnore(join(dir, "pkg"), "pkg"), false)).toBe(
      false,
    );
    // A regular nested .gitignore is still read.
    mkdirSync(join(dir, "pkg2"));
    writeFileSync(join(dir, "pkg2", ".gitignore"), "generated.ts\n");
    expect(
      isIgnored("pkg2/generated.ts", loadNestedIgnore(join(dir, "pkg2"), "pkg2"), false),
    ).toBe(true);
  });

  it("does not read a symlinked ancestor .gitignore", () => {
    const repo = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-link-"));
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "pkg"));
    writeFileSync(join(repo, "real-ignore"), "secret.txt\n");
    symlinkSync("real-ignore", join(repo, ".gitignore"));
    const ancestor = loadAncestorIgnoreRules(join(repo, "pkg"));
    expect(ancestor.excluded).toBe(false);
    expect(isIgnored("secret.txt", ancestor.rules, false)).toBe(false);
  });

  it("still follows a symlinked .git/info/exclude, like git", () => {
    // Not an in-tree file: git reads info/exclude through a link, so ctxpack
    // must too.
    const repo = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-link-"));
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    mkdirSync(join(repo, "pkg"));
    const target = join(mkdtempSync(join(tmpdir(), "ctxpack-gitignore-link-")), "exclude");
    writeFileSync(target, "excluded.txt\n");
    symlinkSync(target, join(repo, ".git", "info", "exclude"));
    const ancestor = loadAncestorIgnoreRules(join(repo, "pkg"));
    expect(isIgnored("excluded.txt", ancestor.rules, false)).toBe(true);
  });
});

describe("gitignore file limits", () => {
  it("reads an ignore file with more lines than the argument limit", () => {
    // Comments keep the compiled rule list small while the line count still
    // exceeds the engine's limit on call arguments, which a spread hits.
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-gitignore-big-"));
    const lines = Array.from({ length: 200_000 }, (_, i) => `# comment ${i}`);
    lines.push("ignored.txt");
    writeFileSync(join(dir, ".gitignore"), lines.join("\n") + "\n");
    const rules = loadIgnoreRules(dir);
    expect(isIgnored("ignored.txt", rules, false)).toBe(true);
    expect(isIgnored("kept.txt", rules, false)).toBe(false);
  });
});
