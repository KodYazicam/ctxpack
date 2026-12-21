import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { walkFiles } from "../src/walk.js";

interface Case {
  name: string;
  patterns: string[];
  files: string[];
}

// The walker's ignore handling is compared against git itself: the files it
// packs must be exactly the untracked files `git ls-files` considers
// non-ignored. Each case is a real pattern combination, not a fixture of the
// implementation.
const CASES: Case[] = [
  {
    name: "a negation can match inside a trailing globstar",
    patterns: ["foo/**", "!important.tmp"],
    files: ["foo/important.tmp", "foo/other.tmp", "foo/bar/important.tmp", "top.txt"],
  },
  {
    name: "children of an un-ignored directory are kept",
    patterns: ["cache", "!cache/"],
    files: ["cache/b.txt", "cache/deep/x.ts", "other.txt"],
  },
  {
    name: "a negation cannot re-include below an excluded directory",
    patterns: ["foo", "!foo/bar.txt"],
    files: ["foo/bar.txt", "foo/other.txt", "bar.txt"],
  },
  {
    name: "a negated directory still lets file rules apply",
    patterns: ["*.log", "!logs/"],
    files: ["logs/app.log", "logs/keep.log", "app.log", "logs/notes.md"],
  },
  {
    name: "a negated globstar re-includes the subtree",
    patterns: ["*.log", "!logs/**"],
    files: ["logs/app.log", "logs/deep/app.log", "app.log"],
  },
  {
    name: "POSIX character classes",
    patterns: ["[[:digit:]].txt", "file[[:alpha:]]?.md"],
    files: ["1.txt", "a.txt", "fileab.md", "file1b.md", "readme.md"],
  },
  {
    name: "middle globstars and directory-only rules compose",
    patterns: ["a/**/gen/", "!a/keep/gen/"],
    files: ["a/gen/x.js", "a/x/gen/y.js", "a/keep/gen/z.js", "b/gen/w.js"],
  },
  {
    name: "a directory-only globstar does not match files",
    patterns: ["foo/**/"],
    files: ["foo/a.txt", "foo/sub/b.txt", "top.txt"],
  },
  {
    name: "a directory-only globstar at the root does not match root files",
    patterns: ["**/"],
    files: ["a.txt", "dir/b.txt"],
  },
  {
    name: "a negation cannot re-include .git",
    patterns: ["!**"],
    files: ["a.txt"],
  },
  {
    name: "a slash inside a bracket expression is a class member, not a separator",
    patterns: ["[a/b].txt"],
    files: ["a.txt", "b.txt", "[a/b].txt", "sub/a.txt"],
  },
  {
    name: "an escaped slash is a separator and its globstar needs a component",
    patterns: ["**\\/x"],
    files: ["x/y", "a/x", "a/b/x"],
  },
  {
    name: "a trailing /**/ only prunes directories below the prefix",
    patterns: ["a/**/"],
    files: ["a/x.txt", "a/b/y.txt", "a/b/c.txt", "top.txt"],
  },
  {
    name: "a directory-only negation does not re-include files",
    patterns: ["a/**", "!**/"],
    files: ["a/b.txt", "a/b/c", "a/dir/x.ts", "top.txt"],
  },
  {
    name: "a directory-only globstar does not re-exclude a traversed subtree",
    patterns: ["foo/**/", "!foo/sub/"],
    files: ["foo/root.txt", "foo/sub/a.txt", "foo/other/b.txt"],
  },
  {
    name: "an all-asterisk segment is a globstar",
    patterns: ["***/gen/**", "!***/gen/keep/**"],
    files: ["a/gen/x.ts", "a/gen/keep/y.ts", "gen/z.ts", "keep.txt"],
  },
  {
    name: "a malformed bracket expression matches nothing",
    patterns: ["[a", "[[:nope:]x]", "x[!]"],
    files: ["a", "[a/b].txt", "x", "xy", "n", "[[:nope:]x]"],
  },
  {
    name: "a reversed range matches only its start",
    patterns: ["[z-a].txt", "[c-a].md"],
    files: ["z.txt", "a.txt", "m.txt", "-.txt", "c.md", "a.md", "b.md", "d.md"],
  },
  {
    name: "a range end is consumed and the previous member resets",
    patterns: ["[0--]", "[a-c-e]"],
    files: ["-", "0", "1", "a", "b", "c", "d", "e"],
  },
  {
    name: "an escaped member inside a class",
    patterns: ["[\\]]", "[a\\-z]"],
    files: ["]", "a", "-", "z", "b", "az"],
  },
  {
    name: "a bracket without a posix suffix falls back to a literal",
    patterns: ["[a[:]b]"],
    files: ["a", "[", ":", "]", "b", "ab"],
  },
  {
    name: "a trailing escape aborts the whole pattern",
    patterns: ["x\\"],
    files: ["x\\", "x", "xy", "xx\\"],
  },
  {
    name: "an inherited object name is not a posix class",
    patterns: ["[[:constructor:]]", "[[:__proto__:]]"],
    files: ["a", "[", "c", "o", "n"],
  },
  {
    name: "a CRLF ignore file and a final line that ends in CR",
    patterns: ["a.txt\r", "b.txt\r\nc.txt\r "],
    files: ["a.txt", "b.txt", "b.txt\r", "c.txt", "c.txt\r", "keep.txt"],
  },
  {
    name: "non-ASCII names are matched as UTF-8 bytes",
    patterns: ["?.txt", "[é].md", "é.md", "??/x"],
    files: ["é.txt", "ab.txt", "é.md", "ü/x", "é/x", "日本語.md"],
  },
];

function gitIgnoredAwareFiles(root: string): string[] {
  return execFileSync("git", ["-C", root, "ls-files", "--others", "--exclude-standard", "-z"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean)
    .sort();
}

describe("walker matches git's ignored-file decisions", () => {
  for (const testCase of CASES) {
    it(testCase.name, () => {
      const root = mkdtempSync(join(tmpdir(), "ctxpack-vs-git-"));
      execFileSync("git", ["-C", root, "init", "-q"]);
      writeFileSync(join(root, ".gitignore"), testCase.patterns.join("\n") + "\n");
      for (const file of testCase.files) {
        const abs = join(root, file);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, "x\n");
      }
      const ours = walkFiles({ root })
        .map((file) => file.path)
        .sort();
      expect(ours).toEqual(gitIgnoredAwareFiles(root));
    });
  }

  // An ignore file is bytes, not text: a line that is not valid UTF-8 still
  // matches the same bytes in a file name, exactly like git's wildmatch. A
  // lossy UTF-8 decode would turn the pattern into U+FFFD and never match.
  const noRawBytes = process.platform === "darwin" || process.platform === "win32";
  it.skipIf(noRawBytes)("matches git when an ignore line is not valid UTF-8", () => {
    const root = mkdtempSync(join(tmpdir(), "ctxpack-vs-git-raw-"));
    execFileSync("git", ["-C", root, "init", "-q"]);
    writeFileSync(join(root, ".gitignore"), Buffer.from("caf\xe9.txt\n", "latin1"));
    writeFileSync(
      Buffer.concat([Buffer.from(`${root}/`), Buffer.from("caf\xe9.txt", "latin1")]),
      "x\n",
    );
    writeFileSync(join(root, "café.txt"), "x\n");
    writeFileSync(join(root, "keep.txt"), "x\n");
    const ours = walkFiles({ root }).map((file) => file.path).sort();
    expect(ours).toEqual(gitIgnoredAwareFiles(root));
  });
});

// Random pattern/tree combinations, generated from a fixed seed so a failure
// is reproducible. The pools cover the syntax families git's wildmatch
// supports: globstars, negations, directory-only rules, classes, and escapes.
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

const FUZZ_PATTERNS = [
  "foo", "foo/", "foo/**", "!foo", "!foo/", "!foo/**",
  "*.log", "!keep.log", "!logs/", "logs/", "logs/**", "!logs/**",
  "cache", "!cache/", "cache/**", "!cache/b.txt",
  "a/**/b", "**/x", "**", "***", "****/", "x/***/y", "!**/keep", "**/keep",
  "docs/*.md", "/root.txt", "root.txt", "!root.txt",
  "src", "src/", "src/**", "!src/keep.ts", "!src/",
  "file?.txt", "[ab].txt", "[!a].txt", "[[:digit:]].txt", "[[:alpha:]].md",
  "\\!literal", "\\#hash", "trailing\\ ", "a**b", "gen/**/x.ts", "!gen/keep/**",
  "deep/**", "!deep/x/", "x/", "x/**", "!x/y.txt",
  "*.tmp", "!important.tmp", "!*.md", "sub/", "!sub/generated.ts",
  "[a/b].txt", "[[:space:]]x.txt", "\\*star.txt", "a\\ b.txt", "!foo/important.tmp",
  "/foo/bar", "foo/**/x.ts", "!/src/keep.ts", "src/**/keep.ts", "**/deep/**",
  "\\[ab].txt", "sub/[a/b].txt", "**/a.txt", "!**/a.txt", "docs/**", "!docs/a.txt",
  "?.txt", "??.txt", "[é]", "é.md", "é/**", "!é/", "日*", "[!é].md",
  "[z-a].txt", "[0--]", "[a[:]b]", "x\\",
  // Repeated globstars, classes with a suspicious member, and patterns that
  // only differ in whether they end in a slash: git's own corner cases.
  "**/**", "a/**/**/b", "foo/*/", "!foo/*/", "!foo/**/bar.txt", "foo/**/!bar.txt",
  "[]a].txt", "[!]a].txt", "a[]b", "[[:upper:]].md", "[^a].txt", "[!]]x",
  "a\\*b", "\\\\", "\\ ", "\\[a].txt", "a.txt ", "a.txt\\ ",
  "*.txt", "!*.txt", "!a.txt", "**/*.md", "!**/*.md", "**/foo/**",
  "foo/**/bar/", "!foo/**/bar/", "*/", "!*/", "*", "!*", "/*", "!/**",
  "sub/**/", "!sub/**/", "sub/*", "sub/**/*.ts", "!sub/**/*.ts",
  "?", "??", "???/", "a?b", "a[b]c", "[a-c]", "[c-a]", "[a-]", "[-a]",
  "deep/x/", "!deep/x/", "deep/*/", "!deep/*/",
  "x/**/", "!x/**/", "x/*", "!x/*",
  "foo/bar", "!foo/bar", "/foo", "!/foo", "foo//bar",
  "trailing ", "trailing\\  ", "#hash", "\\#hash ",
  "a**", "**a", "a/**", "**/a", "a/*b", "*a*",
];

const FUZZ_FILES = [
  "foo", "foo/bar", "foo/important.tmp", "foo/other.tmp", "foo/deep/x.ts", "foo/a.txt",
  "cache/b.txt", "cache/deep/x.ts", "logs/app.log", "logs/keep.log", "logs/notes.md",
  "a/x/b.txt", "a/b/c.txt", "docs/a.md", "docs/deep/b.md", "docs/a.txt",
  "src/main.ts", "src/keep.ts", "x.txt", "x/y.txt", "1.txt", "a.txt", "b.txt",
  "file1.txt", "filea.txt", "keep.md", "top.txt", "important.tmp",
  "gen/x.ts", "gen/keep/y.ts", "deep/x/z.ts", "deep/z.ts", "deep/a.txt",
  "root.txt", "sub/generated.ts", "sub/a.txt", "sub/b.txt", "trailing ",
  "!literal", "#hash", "ab.txt", "[a.txt", " x.txt", "*star.txt", "a b.txt",
  "[a/b].txt", "sub/[a/b].txt", "x/[a/b].txt", "[ab].txt", "sub/[ab].txt",
  "é.txt", "ü/foo.ts", "日本語.md", "😀.txt", "é/keep.ts", "sub/é.ts",
  // Single-character names, names that a class or escape pattern targets, and
  // names that only differ by a trailing space or an uppercase letter.
  "a", "b", "c", "x", "y", "z", "0", "-", "]", "[", "!", "#", "\\", " ",
  "a b.txt", "a*b.txt", "a?b.txt", "a[b].txt", "a]b.txt", "a[b.txt",
  "foo/bar.txt", "foo/star.txt", "foo/sub/bar.txt",
  "sub/x.ts", "sub/deep/y.ts", "deep/x/a.txt", "deep/y/b.txt", "deep/x/keep.ts",
  "A.md", "B.md", "a.md", "b.md", "z.txt", "m.txt", "-.txt", "c.md", "d.md", "e.md",
  "az", "ab", "a.txt ", "a.txt\\ ", "keep.log", "app.log",
];

describe("walker matches git on seeded random combinations", () => {
  it("agrees for every seed", () => {
    const mismatches: string[] = [];
    for (let seed = 1; seed <= 120; seed += 1) {
      const rand = mulberry32(seed);
      const pick = <T,>(items: T[]): T => items[Math.floor(rand() * items.length)];
      const patterns: string[] = [];
      for (let i = 0, n = 1 + Math.floor(rand() * 6); i < n; i += 1) patterns.push(pick(FUZZ_PATTERNS));
      const raw = new Set<string>();
      for (let i = 0, n = 3 + Math.floor(rand() * 15); i < n; i += 1) raw.add(pick(FUZZ_FILES));
      // A path cannot be both a file and a directory: drop ancestors.
      const files = new Set(
        [...raw].filter((path) => ![...raw].some((other) => other.startsWith(`${path}/`))),
      );

      const root = mkdtempSync(join(tmpdir(), "ctxpack-vs-git-fuzz-"));
      execFileSync("git", ["-C", root, "init", "-q"]);
      writeFileSync(join(root, ".gitignore"), patterns.join("\n") + "\n");
      let nestedDir: string | undefined;
      if (rand() < 0.5) {
        nestedDir = pick(["foo", "src", "deep", "sub", "docs", "x"]);
        const nestedPatterns: string[] = [];
        for (let i = 0, n = 1 + Math.floor(rand() * 3); i < n; i += 1) nestedPatterns.push(pick(FUZZ_PATTERNS));
        mkdirSync(join(root, nestedDir), { recursive: true });
        writeFileSync(join(root, nestedDir, ".gitignore"), nestedPatterns.join("\n") + "\n");
      }
      for (const file of files) {
        if (nestedDir && (nestedDir === file || nestedDir.startsWith(`${file}/`))) files.delete(file);
      }
      for (const file of files) {
        const abs = join(root, file);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, "x\n");
      }
      const ours = walkFiles({ root }).map((file) => file.path).sort();
      const theirs = gitIgnoredAwareFiles(root);
      if (JSON.stringify(ours) !== JSON.stringify(theirs)) {
        mismatches.push(
          `seed=${seed} patterns=${JSON.stringify(patterns)}\n  ours=${JSON.stringify(ours)}\n  git =${JSON.stringify(theirs)}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  }, 120_000);
});

describe("walker honours ignores from outside the packed root", () => {
  function writeTree(root: string, files: string[]): void {
    for (const file of files) {
      const abs = join(root, file);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, "x\n");
    }
  }

  it("applies a parent .gitignore and .git/info/exclude", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-ancestor-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    writeFileSync(join(repoRoot, ".gitignore"), "*.generated.ts\n");
    writeFileSync(join(repoRoot, ".git", "info", "exclude"), "excluded.txt\n");
    writeTree(repoRoot, [
      "packages/app/src/a.ts",
      "packages/app/src/x.generated.ts",
      "packages/app/excluded.txt",
      "packages/app/keep.txt",
    ]);

    const root = join(repoRoot, "packages", "app");
    const ours = walkFiles({ root })
      .map((file) => file.path)
      .sort();
    expect(ours).toEqual(["keep.txt", "src/a.ts"]);
    expect(ours).toEqual(gitIgnoredAwareFiles(root));
  });

  it("packs nothing when an ancestor ignores the packed root", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-ancestor-root-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    writeFileSync(join(repoRoot, ".gitignore"), "ignored-dir/\n");
    writeTree(repoRoot, ["ignored-dir/file.txt"]);

    const root = join(repoRoot, "ignored-dir");
    expect(walkFiles({ root })).toEqual([]);
    expect(gitIgnoredAwareFiles(root)).toEqual([]);
  });

  it("honours ancestor rules when the packed root is a symlink", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-ancestor-link-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    writeFileSync(join(repoRoot, ".gitignore"), "skip.txt\n");
    writeFileSync(join(repoRoot, ".git", "info", "exclude"), "excluded.txt\n");
    writeTree(repoRoot, ["pkg/skip.txt", "pkg/excluded.txt", "pkg/keep.txt"]);
    // git resolves the working directory before looking for the repository,
    // so packing the link must read the rules of its real location.
    const link = join(mkdtempSync(join(tmpdir(), "ctxpack-ancestor-link-target-")), "link");
    symlinkSync(join(repoRoot, "pkg"), link);
    const ours = walkFiles({ root: link })
      .map((file) => file.path)
      .sort();
    expect(ours).toEqual(["keep.txt"]);
    expect(ours).toEqual(gitIgnoredAwareFiles(link));
  });

  it("falls back to the repository git dir when commondir is unreadable", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-commondir-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    writeFileSync(join(repoRoot, ".git", "info", "exclude"), "excluded.txt\n");
    // A directory where the worktree pointer file would be: reading it fails,
    // and the walker must use the repository's own git dir instead.
    mkdirSync(join(repoRoot, ".git", "commondir"));
    writeTree(repoRoot, ["excluded.txt", "keep.txt"]);
    expect(walkFiles({ root: repoRoot }).map((file) => file.path).sort()).toEqual(["keep.txt"]);
  });

  it("reads the shared info/exclude from a linked worktree", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-worktree-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    execFileSync("git", ["-C", repoRoot, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repoRoot, "config", "user.name", "ctxpack test"]);
    writeFileSync(join(repoRoot, "README.md"), "root\n");
    execFileSync("git", ["-C", repoRoot, "add", "."]);
    execFileSync("git", ["-C", repoRoot, "commit", "-qm", "one"]);
    writeFileSync(join(repoRoot, ".git", "info", "exclude"), "excluded.txt\n");

    const worktree = join(mkdtempSync(join(tmpdir(), "ctxpack-worktree-link-")), "wt");
    execFileSync("git", ["-C", repoRoot, "worktree", "add", "-q", worktree]);
    writeTree(worktree, ["pkg/excluded.txt", "pkg/keep.txt"]);

    const root = join(worktree, "pkg");
    const ours = walkFiles({ root })
      .map((file) => file.path)
      .sort();
    expect(ours).toEqual(["keep.txt"]);
    expect(ours).toEqual(gitIgnoredAwareFiles(root));
  });

  it("stops at an ignored ancestor: its .gitignore is never read", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-ancestor-prune-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    writeFileSync(join(repoRoot, ".gitignore"), "pkg/\n");
    writeTree(repoRoot, ["pkg/.gitignore", "pkg/app/keep.txt", "pkg/app/other.txt"]);
    // git prunes pkg/ before reading this file, so the negation re-includes
    // nothing: an ignored ancestor hides its whole subtree.
    writeFileSync(join(repoRoot, "pkg", ".gitignore"), "!app/\n");

    const root = join(repoRoot, "pkg", "app");
    expect(walkFiles({ root })).toEqual([]);
    expect(gitIgnoredAwareFiles(root)).toEqual([]);
  });

  it("lets a negated directory pattern keep its subtree reachable", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-ancestor-negate-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    writeFileSync(join(repoRoot, ".gitignore"), "foo/\n!foo/\n");
    writeTree(repoRoot, ["foo/bar/keep.txt"]);

    const root = join(repoRoot, "foo", "bar");
    const ours = walkFiles({ root }).map((file) => file.path);
    expect(ours).toEqual(["keep.txt"]);
    expect(ours.sort()).toEqual(gitIgnoredAwareFiles(root));
  });

  it("reads only a regular .gitignore, like git", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-ignore-link-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    // git opens .gitignore with O_NOFOLLOW: the link contributes no rules.
    writeFileSync(join(repoRoot, "real-ignore"), "secret.txt\n");
    symlinkSync("real-ignore", join(repoRoot, ".gitignore"));
    writeTree(repoRoot, ["secret.txt", "keep.txt"]);

    const ours = walkFiles({ root: repoRoot }).map((file) => file.path).sort();
    expect(ours).toContain("secret.txt");
    expect(ours).toEqual(gitIgnoredAwareFiles(repoRoot));
  });

  it("still follows a symlinked .git/info/exclude, like git", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ctxpack-exclude-link-"));
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    const outside = mkdtempSync(join(tmpdir(), "ctxpack-exclude-target-"));
    writeFileSync(join(outside, "exclude"), "excluded.txt\n");
    // info/exclude is not part of the working tree: git follows the link.
    rmSync(join(repoRoot, ".git", "info", "exclude"));
    symlinkSync(join(outside, "exclude"), join(repoRoot, ".git", "info", "exclude"));
    writeTree(repoRoot, ["pkg/excluded.txt", "pkg/keep.txt"]);

    const root = join(repoRoot, "pkg");
    const ours = walkFiles({ root }).map((file) => file.path).sort();
    expect(ours).toEqual(["keep.txt"]);
    expect(ours).toEqual(gitIgnoredAwareFiles(root));
  });
});

// The ancestor chain is the subtlest part of the ignore model: a rule above
// the packed root is matched as if git evaluated it from the repository root,
// an anchored pattern stays anchored where it was declared, and an ignored
// ancestor prunes its whole subtree before its .gitignore is ever read. The
// seeded combinations below compare a pack of a subdirectory against git
// itself, with ignore files at the repository root, in .git/info/exclude, and
// at several levels between.
describe("walker matches git when packing a subdirectory", () => {
  it("agrees for every seed with ancestor rules", () => {
    const mismatches: string[] = [];
    for (let seed = 1; seed <= 200; seed += 1) {
      const rand = mulberry32(seed);
      const pick = <T,>(items: T[]): T => items[Math.floor(rand() * items.length)];
      const repo = mkdtempSync(join(tmpdir(), "ctxpack-vs-git-ancestor-"));
      try {
        execFileSync("git", ["-C", repo, "init", "-q"]);
        const lines = (n: number): string => {
          const out: string[] = [];
          for (let i = 0; i < n; i += 1) out.push(pick(FUZZ_PATTERNS));
          return out.join("\n") + "\n";
        };
        writeFileSync(join(repo, ".gitignore"), lines(1 + Math.floor(rand() * 4)));
        writeFileSync(join(repo, ".git", "info", "exclude"), lines(1 + Math.floor(rand() * 3)));
        const chain = pick([["pkg"], ["pkg", "app"], ["src"], ["a", "b"], ["deep", "x"]]);
        let dir = repo;
        for (const part of chain) {
          dir = join(dir, part);
          mkdirSync(dir, { recursive: true });
          if (rand() < 0.5) {
            writeFileSync(join(dir, ".gitignore"), lines(1 + Math.floor(rand() * 3)));
          }
        }
        const raw = new Set<string>();
        for (let i = 0, n = 4 + Math.floor(rand() * 16); i < n; i += 1) {
          const parts: string[] = [];
          for (let d = 0, depth = Math.floor(rand() * 3); d < depth; d += 1) {
            parts.push(pick(["a", "b", "x", "foo", "src", "sub", "app", "pkg"]));
          }
          parts.push(pick(FUZZ_FILES));
          raw.add(parts.join("/"));
        }
        // A path cannot be both a file and a directory: drop ancestors.
        const files = [...raw].filter(
          (path) => ![...raw].some((other) => other.startsWith(`${path}/`)),
        );
        for (const file of files) {
          const abs = join(dir, file);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, "x\n");
        }
        const ours = walkFiles({ root: dir }).map((file) => file.path).sort();
        const theirs = gitIgnoredAwareFiles(dir);
        if (JSON.stringify(ours) !== JSON.stringify(theirs)) {
          mismatches.push(
            `seed=${seed} root=${dir}\n  ours=${JSON.stringify(ours)}\n  git =${JSON.stringify(theirs)}`,
          );
        }
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }
    expect(mismatches).toEqual([]);
  }, 300_000);
});
