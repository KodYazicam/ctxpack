import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { changedFiles } from "../src/git.js";
import { packContext } from "../src/mcp-tools.js";
import { walkFiles } from "../src/walk.js";
import { run } from "../src/cli.js";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-git-"));
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "ctxpack test");
  git(root, "config", "commit.gpgsign", "false");
  return root;
}

function write(root: string, rel: string, body: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body);
}

describe("changedFiles", () => {
  it("lists modified and untracked files against HEAD", () => {
    const root = repo();
    write(root, "a.txt", "one\n");
    write(root, "sub/s.txt", "s\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");

    write(root, "a.txt", "two\n");
    write(root, "new.txt", "new\n");
    write(root, "sub/new2.txt", "new2\n");

    expect(changedFiles({ root })).toEqual(["a.txt", "new.txt", "sub/new2.txt"]);
  });

  it("compares against an arbitrary ref", () => {
    const root = repo();
    write(root, "a.txt", "one\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    write(root, "b.txt", "b\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "two");

    expect(changedFiles({ root, ref: "HEAD~1" })).toEqual(["b.txt"]);
  });

  it("lists only staged files for a staged comparison", () => {
    const root = repo();
    write(root, "a.txt", "one\n");
    write(root, "b.txt", "b\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");

    write(root, "a.txt", "two\n");
    write(root, "b.txt", "b2\n");
    git(root, "add", "a.txt");
    write(root, "untracked.txt", "u\n");

    expect(changedFiles({ root, staged: true })).toEqual(["a.txt"]);
    // --staged --since <ref> compares the index to the ref.
    expect(changedFiles({ root, staged: true, ref: "HEAD" })).toEqual(["a.txt"]);
  });

  it("works before the first commit", () => {
    const root = repo();
    write(root, "a.txt", "a\n");
    write(root, "sub/b.txt", "b\n");
    // No HEAD yet: every file is new, and a staged comparison still works.
    expect(changedFiles({ root })).toEqual(["a.txt", "sub/b.txt"]);
    write(root, "staged.txt", "s\n");
    git(root, "add", "staged.txt");
    expect(changedFiles({ root, staged: true })).toEqual(["staged.txt"]);
    expect(changedFiles({ root, staged: true, ref: "HEAD" })).toEqual(["staged.txt"]);
  });

  it("scopes paths to a packed subdirectory", () => {
    const root = repo();
    write(root, "outside.txt", "o\n");
    write(root, "sub/inside.txt", "i\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");

    write(root, "outside.txt", "o2\n");
    write(root, "sub/inside.txt", "i2\n");
    write(root, "sub/new.txt", "n\n");

    expect(changedFiles({ root: join(root, "sub") })).toEqual(["inside.txt", "new.txt"]);
  });

  it("keeps literal filenames that look like globs", () => {
    const root = repo();
    write(root, "weird[1]*.ts", "x\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    write(root, "weird[1]*.ts", "y\n");

    const changed = changedFiles({ root });
    expect(changed).toEqual(["weird[1]*.ts"]);
    const walked = walkFiles({ root, onlyPaths: changed }).map((file) => file.path);
    expect(walked).toEqual(["weird[1]*.ts"]);
  });

  it("fails clearly outside a repository or for an unknown ref", () => {
    const plain = mkdtempSync(join(tmpdir(), "ctxpack-notgit-"));
    expect(() => changedFiles({ root: plain })).toThrow(/not a git repository/);

    const root = repo();
    write(root, "a.txt", "a\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    expect(() => changedFiles({ root, ref: "nope" })).toThrow(/unknown git revision: nope/);
  });

  it("rejects a revision that starts with a dash instead of running it as a git option", () => {
    const root = repo();
    write(root, "a.txt", "a\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    const target = join(root, "pwned.txt");
    expect(() => changedFiles({ root, ref: `--output=${target}` })).toThrow(/invalid git revision/);
    expect(() => changedFiles({ root, ref: "--ext-diff" })).toThrow(/invalid git revision/);
  });

  it("keeps non-ASCII, spaces, and newlines in changed paths", () => {
    const root = repo();
    write(root, "base.txt", "base\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");

    write(root, "über.ts", "u\n");
    git(root, "add", "über.ts");
    write(root, "über.ts", "u2\n");
    write(root, " leading and trailing .txt ", "s\n");
    write(root, "line\nbreak.txt", "n\n");

    const changed = changedFiles({ root });
    expect(changed).toEqual(
      [" leading and trailing .txt ", "line\nbreak.txt", "über.ts"].sort(),
    );
    // --staged sees the index, where only über.ts is staged.
    expect(changedFiles({ root, staged: true })).toEqual(["über.ts"]);

    const walked = walkFiles({ root, onlyPaths: changed })
      .map((file) => file.path)
      .sort();
    expect(walked).toEqual(changed);
  });

  it.skipIf(process.platform === "win32")("keeps a backslash in a POSIX filename", () => {
    const root = mkdtempSync(join(tmpdir(), "ctxpack-backslash-"));
    write(root, "a\\b.txt", "x\n");
    expect(walkFiles({ root, onlyPaths: ["a\\b.txt"] }).map((file) => file.path)).toEqual([
      "a\\b.txt",
    ]);
  });

  it("scopes the MCP pack_context helper to a diff", () => {
    const root = repo();
    write(root, "base.ts", "export const base = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    write(root, "base.ts", "export const base = 2;\n");
    write(root, "fresh.ts", "export const fresh = 1;\n");

    const output = packContext({ root, since: "HEAD" });
    expect(output.result.files.map((file) => file.path).sort()).toEqual(["base.ts", "fresh.ts"]);
  });
});

describe("cli changed-file flags", () => {
  function runVerbose(root: string, ...flags: string[]): { code: number; errors: string } {
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "--dry-run", "--verbose", ...flags]);
    } finally {
      console.error = origErr;
    }
    return { code, errors: errors.join("\n") };
  }

  it("packs only files changed since a ref", () => {
    const root = repo();
    write(root, "base.ts", "export const base = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    write(root, "base.ts", "export const base = 2;\n");
    write(root, "fresh.ts", "export const fresh = 1;\n");

    const { code, errors } = runVerbose(root, "--changed");
    expect(code).toBe(0);
    expect(errors).toContain("changed 2 file(s) vs HEAD");
    expect(errors).toContain("keep    base.ts");
    expect(errors).toContain("keep    fresh.ts");
  });

  it("packs a repository before its first commit", () => {
    const root = repo();
    write(root, "a.ts", "export const a = 1;\n");
    const changed = runVerbose(root, "--changed");
    expect(changed.code).toBe(0);
    expect(changed.errors).toContain("keep    a.ts");
    git(root, "add", "a.ts");
    const staged = runVerbose(root, "--staged");
    expect(staged.code).toBe(0);
    expect(staged.errors).toContain("keep    a.ts");
  });

  it("rejects contradictory flags and bad refs", () => {
    const root = repo();
    write(root, "a.txt", "a\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    expect(run([root, "--changed", "--since", "HEAD"])).toBe(1);
    expect(run([root, "--changed", "--staged"])).toBe(1);
    expect(run([root, "--since", "nope"])).toBe(1);
    expect(run([root, "--since=--no-index"])).toBe(1);
  });

  it("reports a non-repository root", () => {
    const plain = mkdtempSync(join(tmpdir(), "ctxpack-notgit-cli-"));
    write(plain, "a.txt", "a\n");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([plain, "--changed"]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("not a git repository");
  });
});
