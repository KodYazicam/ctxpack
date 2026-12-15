import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
});
