import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { CONFIG_FILE } from "../src/config.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-files-from-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
}

function fixture(): string {
  return project({
    "README.md": "# demo\n",
    "src/index.ts": "export const n = 1;\n",
    "src/other.ts": "export const other = 2;\n",
    "src/ignored.ts": "export const ignored = 3;\n",
    ".gitignore": "src/ignored.ts\n",
    "weird[1]*.ts": "export const weird = 4;\n",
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

function listFile(root: string, name: string, entries: string[]): string {
  const path = join(root, name);
  writeFileSync(path, entries.map((entry) => `${entry}\n`).join(""));
  return path;
}

describe("--files-from", () => {
  it("packs only the listed paths", () => {
    const root = fixture();
    const list = listFile(root, "files.txt", ["src/index.ts"]);
    const { code, errors } = capture([root, "--files-from", list, "--dry-run", "--verbose"]);
    expect(code).toBe(0);
    expect(errors).toContain("keep    src/index.ts");
    expect(errors).not.toContain("keep    README.md");
    expect(errors).toContain("files-from 1 path(s)");
  });

  it("keeps nothing for an empty list", () => {
    const root = fixture();
    const list = listFile(root, "empty.txt", []);
    const { code, errors } = capture([root, "--files-from", list, "--dry-run", "--verbose"]);
    expect(code).toBe(0);
    expect(errors).not.toContain("keep");
  });

  it("narrows instead of forcing: ignore rules still apply", () => {
    const root = fixture();
    const list = listFile(root, "files.txt", ["src/ignored.ts", "README.md"]);
    const { code, errors } = capture([root, "--files-from", list, "--dry-run", "--verbose"]);
    expect(code).toBe(0);
    expect(errors).toContain("keep    README.md");
    expect(errors).not.toContain("keep    src/ignored.ts");
  });

  it("composes with --include", () => {
    const root = fixture();
    const list = listFile(root, "files.txt", ["README.md", "src/index.ts"]);
    const { code, errors } = capture([
      root,
      "--files-from",
      list,
      "--include",
      "src/**",
      "--dry-run",
      "--verbose",
    ]);
    expect(code).toBe(0);
    expect(errors).toContain("keep    src/index.ts");
    expect(errors).not.toContain("keep    README.md");
  });

  it("matches literal names that look like globs", () => {
    const root = fixture();
    const list = listFile(root, "files.txt", ["weird[1]*.ts"]);
    const { code, errors } = capture([root, "--files-from", list, "--dry-run", "--verbose"]);
    expect(code).toBe(0);
    expect(errors).toContain("keep    weird[1]*.ts");
  });

  it("reads CRLF, a BOM, and duplicates", () => {
    const root = fixture();
    const list = join(root, "files.txt");
    writeFileSync(list, "\uFEFFsrc/index.ts\r\nsrc/index.ts\r\nREADME.md\r\n");
    const { code, errors } = capture([root, "--files-from", list, "--dry-run", "--verbose"]);
    expect(code).toBe(0);
    expect(errors).toContain("keep    src/index.ts");
    expect(errors).toContain("keep    README.md");
    expect(errors.match(/keep    src\/index\.ts/g)).toHaveLength(1);
  });

  it("accepts --files-from=value and repeats the flag", () => {
    const root = fixture();
    const first = listFile(root, "first.txt", ["README.md"]);
    const second = listFile(root, "second.txt", ["src/other.ts"]);
    const { code, errors } = capture([
      root,
      `--files-from=${first}`,
      "--files-from",
      second,
      "--dry-run",
      "--verbose",
    ]);
    expect(code).toBe(0);
    expect(errors).toContain("keep    README.md");
    expect(errors).toContain("keep    src/other.ts");
    expect(errors).toContain("files-from 2 path(s)");
  });

  it("rejects a flag as the value instead of reading a file named like it", () => {
    const root = fixture();
    const { code, errors } = capture([root, "--files-from", "--dry-run"]);
    expect(code).toBe(1);
    expect(errors).toContain("--files-from requires a value");
  });

  it("fails on an unreadable list", () => {
    const root = fixture();
    const missing = join(root, "missing.txt");
    const { code, errors } = capture([root, "--files-from", missing]);
    expect(code).toBe(1);
    expect(errors).toContain("cannot read files-from");
    expect(errors).toContain(missing);
  });

  it("applies to stats and secrets", () => {
    const root = project({
      "one.ts": 'const a = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n',
      "two.ts": 'const b = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n',
    });
    const list = listFile(root, "files.txt", ["one.ts"]);

    const stats = capture(["stats", root, "--files-from", list, "--json"]);
    expect(stats.code).toBe(0);
    expect(JSON.parse(stats.stdout).files).toBe(1);

    const secrets = capture(["secrets", root, "--files-from", list, "--json"]);
    expect(secrets.code).toBe(0);
    const parsed = JSON.parse(secrets.stdout) as { count: number; hits: Array<{ path: string }> };
    expect(parsed.count).toBe(1);
    expect(parsed.hits[0]?.path).toBe("one.ts");
  });

  it("resolves a config filesFrom relative to the config file and merges the CLI list", () => {
    const root = fixture();
    writeFileSync(join(root, "config-list.txt"), "README.md\n");
    writeFileSync(join(root, "cli-list.txt"), "src/index.ts\n");
    writeFileSync(
      join(root, CONFIG_FILE),
      JSON.stringify({ filesFrom: ["config-list.txt"], tree: false }),
    );
    const { code, errors } = capture([
      root,
      "--files-from",
      join(root, "cli-list.txt"),
      "--dry-run",
      "--verbose",
    ]);
    expect(code).toBe(0);
    expect(errors).toContain("keep    README.md");
    expect(errors).toContain("keep    src/index.ts");
  });
});

describe("--files-from with git filters", () => {
  function repo(): string {
    const root = mkdtempSync(join(tmpdir(), "ctxpack-files-from-git-"));
    const git = (...args: string[]): string =>
      execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "ctxpack test");
    git("config", "commit.gpgsign", "false");
    return root;
  }

  it("intersects the listed paths with the changed set", () => {
    const root = repo();
    const git = (...args: string[]): string =>
      execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
    writeFileSync(join(root, "base.ts"), "export const base = 1;\n");
    writeFileSync(join(root, "unchanged.ts"), "export const same = 1;\n");
    git("add", ".");
    git("commit", "-qm", "one");
    writeFileSync(join(root, "base.ts"), "export const base = 2;\n");
    writeFileSync(join(root, "fresh.ts"), "export const fresh = 1;\n");

    // The list lives outside the repository so it is not itself a changed file.
    const list = join(mkdtempSync(join(tmpdir(), "ctxpack-files-from-list-")), "files.txt");
    writeFileSync(list, "base.ts\nfresh.ts\nunchanged.ts\n");
    const { code, errors } = capture([
      root,
      "--since",
      "HEAD",
      "--files-from",
      list,
      "--dry-run",
      "--verbose",
    ]);
    expect(code).toBe(0);
    expect(errors).toContain("changed 2 file(s) vs HEAD");
    expect(errors).toContain("files-from 3 path(s)");
    expect(errors).toContain("keep    base.ts");
    expect(errors).toContain("keep    fresh.ts");
    expect(errors).not.toContain("keep    unchanged.ts");
  });
});
