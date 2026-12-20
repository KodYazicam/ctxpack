import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectStats, formatStats } from "../src/stats.js";
import { estimateTokens } from "../src/tokens.js";
import { run } from "../src/cli.js";
import { statsContext } from "../src/mcp-tools.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-stats-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
}

function fixture(): string {
  return project({
    "a.ts": "export const a = 1;\n",
    "src/c.ts": "export const c = 2;\n",
    "b.md": "# hi\n",
    "big.txt": "a".repeat(5000),
    "secret.ts": 'const key = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n',
  });
}

function capture(argv: string[]): { code: number; stdout: string; errors: string } {
  const chunks: string[] = [];
  const errors: string[] = [];
  const origWrite = process.stdout.write;
  const origErr = console.error;
  const origLog = console.log;
  process.stdout.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  console.error = (msg?: unknown) => {
    errors.push(String(msg ?? ""));
  };
  console.log = (msg?: unknown) => {
    chunks.push(String(msg ?? "") + "\n");
  };
  let code: number;
  try {
    code = run(argv);
  } finally {
    process.stdout.write = origWrite;
    console.error = origErr;
    console.log = origLog;
  }
  return { code, stdout: chunks.join(""), errors: errors.join("\n") };
}

describe("collectStats", () => {
  it("counts files, bytes, tokens, extensions, and secrets", () => {
    const root = fixture();
    const stats = collectStats({ root, top: 2 });
    expect(stats.root).toBe(root);
    expect(stats.files).toBe(5);
    expect(stats.bytes).toBe(
      ["export const a = 1;\n", "export const c = 2;\n", "# hi\n", "a".repeat(5000), 'const key = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n']
        .map((body) => Buffer.byteLength(body))
        .reduce((sum, size) => sum + size, 0),
    );
    expect(stats.tokens).toBe(
      [
        "export const a = 1;\n",
        "export const c = 2;\n",
        "# hi\n",
        "a".repeat(5000),
        'const key = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n',
      ]
        .map(estimateTokens)
        .reduce((sum, tokens) => sum + tokens, 0),
    );
    expect(stats.secrets).toBeGreaterThanOrEqual(1);

    const ts = stats.byExtension.find((entry) => entry.extension === ".ts");
    expect(ts?.files).toBe(3);
    expect(stats.byExtension.reduce((sum, entry) => sum + entry.files, 0)).toBe(5);
    expect(stats.byExtension[0].tokens).toBeGreaterThanOrEqual(stats.byExtension.at(-1)!.tokens);

    expect(stats.largest).toHaveLength(2);
    expect(stats.largest[0].path).toBe("big.txt");
    expect(stats.largest[0].tokens).toBe(estimateTokens("a".repeat(5000)));
  });

  it("breaks ties by extension and path", () => {
    const root = project({ "b.txt": "x\n", "a.md": "x\n" });
    const stats = collectStats({ root });
    expect(stats.byExtension.map((entry) => entry.extension)).toEqual([".md", ".txt"]);
    expect(stats.largest.map((entry) => entry.path)).toEqual(["a.md", "b.txt"]);

    // The same tie in the opposite walk order exercises the other side of
    // the extension comparison.
    const reversed = project({ "a.txt": "x\n", "b.md": "x\n" });
    expect(collectStats({ root: reversed }).byExtension.map((entry) => entry.extension)).toEqual([
      ".md",
      ".txt",
    ]);
  });

  it("labels extensionless files and honours the byte cap", () => {
    const root = project({ Makefile: "all:\n", "big.log": "b".repeat(4000) });
    const stats = collectStats({ root, maxFileBytes: 100 });
    expect(stats.byExtension.map((entry) => entry.extension).sort()).toEqual(["(none)", ".log"]);
    const big = stats.largest.find((entry) => entry.path === "big.log");
    expect(big?.bytes).toBe(4000);
    expect(big?.tokens).toBe(estimateTokens("b".repeat(100)));
  });

  it("narrows with include and ignore", () => {
    const root = fixture();
    expect(collectStats({ root, include: ["*.md"] }).files).toBe(1);
    expect(collectStats({ root, ignore: ["*.md", "big.txt"] }).files).toBe(3);
  });

  it("rejects a missing root, a non-directory, and a bad top", () => {
    const root = fixture();
    expect(() => collectStats({ root: join(root, "nope") })).toThrow(/root does not exist/);
    expect(() => collectStats({ root: join(root, "a.ts") })).toThrow(/root is not a directory/);
    expect(() => collectStats({ root, top: -1 })).toThrow(/top must be a non-negative integer/);
    expect(() => collectStats({ root, top: 1.5 })).toThrow(/top must be a non-negative integer/);
  });
});

describe("stats cli", () => {
  it("prints the human report", () => {
    const root = fixture();
    const { code, stdout } = capture(["stats", root, "--top", "2"]);
    expect(code).toBe(0);
    expect(stdout).toContain(`root      ${root}`);
    expect(stdout).toContain("files     5");
    expect(stdout).toContain("by extension:");
    expect(stdout).toContain("largest files:");
    expect(stdout).toContain("big.txt");
  });

  it("prints stable, parseable JSON", () => {
    const root = fixture();
    const first = capture(["stats", root, "--json"]);
    const second = capture(["stats", root, "--json"]);
    expect(first.code).toBe(0);
    expect(first.stdout).toBe(second.stdout);
    expect(JSON.parse(first.stdout)).toEqual(collectStats({ root }));
  });

  it("exits 1 with a clear message for a missing root or a bad top", () => {
    const root = fixture();
    const missing = capture(["stats", join(root, "nope")]);
    expect(missing.code).toBe(1);
    expect(missing.errors).toContain("root does not exist");

    const badTop = capture(["stats", root, "--top", "abc"]);
    expect(badTop.code).toBe(1);
    expect(badTop.errors).toContain("top must be a non-negative integer");

    const unknown = capture(["stats", root, "--nope"]);
    expect(unknown.code).toBe(1);
    expect(unknown.errors).toContain("Unknown option: --nope");
  });

  it("supports --flag=value and --help", () => {
    const root = fixture();
    const { code, stdout } = capture(["stats", root, "--top=1", "--include=*.md"]);
    expect(code).toBe(0);
    expect(stdout).toContain("files     1");
    const help = capture(["stats", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("ctxpack stats");
  });

  it("reads --ignore-file", () => {
    const root = fixture();
    const file = join(mkdtempSync(join(tmpdir(), "ctxpack-stats-ignore-")), "ctx.ignore");
    writeFileSync(file, "# drop the big text file\n*.txt\n");
    const { code, stdout } = capture(["stats", root, "--json", "--ignore-file", file]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).files).toBe(4);
  });
});

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-stats-git-"));
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "ctxpack test");
  git(root, "config", "commit.gpgsign", "false");
  return root;
}

describe("stats git filters", () => {
  it("collectStats honours onlyPaths", () => {
    const root = repo();
    writeFileSync(join(root, "base.ts"), "export const base = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    writeFileSync(join(root, "base.ts"), "export const base = 2;\n");
    writeFileSync(join(root, "fresh.ts"), "export const fresh = 1;\n");

    const stats = collectStats({ root, onlyPaths: ["fresh.ts"] });
    expect(stats.files).toBe(1);
    expect(stats.largest.map((entry) => entry.path)).toEqual(["fresh.ts"]);
    // The empty set keeps nothing: a clean tree has no changed files.
    expect(collectStats({ root, onlyPaths: [] }).files).toBe(0);
  });

  it("scopes the CLI scan to changed, ref, and staged files", () => {
    const root = repo();
    writeFileSync(join(root, "base.ts"), "export const base = 1;\n");
    writeFileSync(join(root, "old.ts"), "export const old = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    writeFileSync(join(root, "base.ts"), "export const base = 2;\n");
    writeFileSync(join(root, "fresh.ts"), "export const fresh = 1;\n");
    git(root, "add", "base.ts");

    const paths = (argv: string[]): string[] => {
      const result = capture(argv);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout) as { largest: Array<{ path: string }> };
      return parsed.largest.map((entry) => entry.path).sort();
    };

    // Working tree vs HEAD: modified plus untracked, like pack.
    expect(paths(["stats", root, "--json", "--changed"])).toEqual(["base.ts", "fresh.ts"]);
    expect(paths(["stats", root, "--json", "--since", "HEAD"])).toEqual(["base.ts", "fresh.ts"]);
    // The index holds only base.ts.
    expect(paths(["stats", root, "--json", "--staged"])).toEqual(["base.ts"]);
    expect(paths(["stats", root, "--json", "--staged", "--since", "HEAD"])).toEqual(["base.ts"]);
    // Include / ignore still compose with the changed set.
    expect(paths(["stats", root, "--json", "--changed", "--include", "*.md"])).toEqual([]);
    expect(paths(["stats", root, "--json", "--changed", "--ignore", "fresh.ts"])).toEqual([
      "base.ts",
    ]);
  });

  it("rejects contradictory flags, bad refs, and non-repository roots", () => {
    const root = repo();
    writeFileSync(join(root, "a.txt"), "a\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");

    const both = capture(["stats", root, "--changed", "--since", "HEAD"]);
    expect(both.code).toBe(1);
    expect(both.errors).toContain("--changed and --since are mutually exclusive");

    const staged = capture(["stats", root, "--changed", "--staged"]);
    expect(staged.code).toBe(1);
    expect(staged.errors).toContain("--changed and --staged are mutually exclusive");

    const badRef = capture(["stats", root, "--since", "nope"]);
    expect(badRef.code).toBe(1);
    expect(badRef.errors).toContain("unknown git revision: nope");

    const plain = mkdtempSync(join(tmpdir(), "ctxpack-stats-notgit-"));
    writeFileSync(join(plain, "a.txt"), "a\n");
    const notGit = capture(["stats", plain, "--changed"]);
    expect(notGit.code).toBe(1);
    expect(notGit.errors).toContain("not a git repository");
  });

  it("exposes the filters through the MCP stats helper", () => {
    const root = repo();
    writeFileSync(join(root, "base.ts"), "export const base = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    writeFileSync(join(root, "base.ts"), "export const base = 2;\n");
    writeFileSync(join(root, "fresh.ts"), "export const fresh = 1;\n");

    expect(statsContext({ root, since: "HEAD" }).files).toBe(2);
    expect(statsContext({ root, since: "HEAD", include: ["fresh.ts"] }).files).toBe(1);
  });
});

describe("formatStats", () => {
  it("is empty-safe", () => {
    const text = formatStats({
      root: "/x",
      files: 0,
      bytes: 0,
      tokens: 0,
      secrets: 0,
      byExtension: [],
      largest: [],
    });
    expect(text).toContain("(no files)");
  });

  it("formats a report with more extensions than the argument limit", () => {
    // Math.max(...list) throws once the list outgrows the engine's limit on
    // call arguments; a repository with very many distinct extensions (or a
    // huge --top) must still print.
    const count = 150_000;
    const byExtension = Array.from({ length: count }, (_, i) => ({
      extension: `.e${i}`,
      files: 1,
      bytes: 1,
      tokens: 1,
    }));
    const text = formatStats({
      root: "/repo",
      files: count,
      bytes: count,
      tokens: count,
      secrets: 0,
      byExtension,
      largest: [{ path: "a.txt", bytes: 1, tokens: 1 }],
    });
    expect(text).toContain(".e0");
    expect(text).toContain(`.e${count - 1}`);
  });

  it("escapes control characters in paths and extensions", () => {
    const text = formatStats({
      root: "/tmp/a\nb",
      files: 1,
      bytes: 4,
      tokens: 2,
      secrets: 0,
      byExtension: [{ extension: ".\nts", files: 1, bytes: 4, tokens: 2 }],
      largest: [{ path: "src/a\nb.ts", bytes: 4, tokens: 2 }],
    });
    expect(text).toContain("root      /tmp/a\\nb");
    expect(text).toContain(".\\nts");
    expect(text).toContain("src/a\\nb.ts");
    // One entry is one line: neither the extension nor the path splits.
    expect(text.split("\n").filter((line) => line.includes("b.ts"))).toHaveLength(1);
  });
});
