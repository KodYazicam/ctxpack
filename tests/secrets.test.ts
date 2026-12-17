import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { scanSecrets } from "../src/mcp-tools.js";

const SECRET = 'const key = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n';

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-secrets-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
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

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

function gitProject(files: Record<string, string>): string {
  const root = project(files);
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "ctxpack test");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "add", ".");
  git(root, "commit", "-qm", "one");
  return root;
}

describe("scanSecrets defaultIgnores", () => {
  it("skips the built-in noise directories unless disabled", () => {
    const root = project({ "src/config.ts": SECRET, "dist/generated.ts": SECRET });
    expect(scanSecrets({ root }).hits.map((hit) => hit.path)).toEqual(["src/config.ts"]);
    expect(
      scanSecrets({ root, defaultIgnores: false })
        .hits.map((hit) => hit.path)
        .sort(),
    ).toEqual(["dist/generated.ts", "src/config.ts"]);
  });
});

describe("ctxpack secrets command", () => {
  it("escapes control characters in a reported path", () => {
    const root = project({ "sec\nret.txt": SECRET });
    const { code, stdout } = capture(["secrets", root]);
    expect(code).toBe(0);
    expect(stdout).toContain("sec\\nret.txt:1");
    expect(stdout).not.toContain("sec\nret.txt:1");
  });

  it("escapes control characters in a reported snippet", () => {
    const root = project({
      "evil.txt": "password=supersecretvalue123 \u001b[31mred\u001b[0m \u009b31mred\u009b[0m \u001b]0;title\u0007\n",
    });
    const { code, stdout } = capture(["secrets", root]);
    expect(code).toBe(0);
    // The escape is shown as text, so a scanned repository cannot drive the
    // terminal that prints the report.
    expect(stdout).toContain("\\u001b[31mred\\u001b[0m");
    expect(stdout).toContain("\\u009b31mred\\u009b[0m");
    expect(stdout).not.toContain("\u001b");
    expect(stdout).not.toContain("\u009b");
    expect(stdout).not.toContain("\u0007");
    // The structured form is the same display snippet, not a second copy of
    // the raw line.
    expect(scanSecrets({ root }).hits[0]?.snippet).not.toContain("\u001b");
    expect(scanSecrets({ root }).hits[0]?.snippet).not.toContain("\u009b");
  });

  it("prints one redacted line per hit", () => {
    const root = project({ "src/config.ts": SECRET, "README.md": "# clean\n" });
    const { code, stdout } = capture(["secrets", root]);
    expect(code).toBe(0);
    expect(stdout).toContain(`root      ${root}`);
    expect(stdout).toContain("files     2");
    expect(stdout).toContain("secrets   1");
    expect(stdout).toContain("src/config.ts:1  openai-key");
    expect(stdout).toContain("[REDACTED]");
    expect(stdout).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234567890ab");
  });

  it("prints the MCP-shaped JSON with --json", () => {
    const root = project({ "src/config.ts": SECRET });
    const { code, stdout } = capture(["secrets", root, "--json"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed).toEqual(scanSecrets({ root }));
    expect(Object.keys(parsed).sort()).toEqual([
      "count",
      "hits",
      "root",
      "scannedFiles",
      "truncated",
    ]);
  });

  it("prints SARIF for code scanning without the secret", () => {
    const root = project({
      "src/config.ts": SECRET,
      "src/ü ç.ts": SECRET,
      "clean.ts": "export const a = 1;\n",
    });
    const { code, stdout } = capture(["secrets", root, "--sarif"]);
    expect(code).toBe(0);
    const sarif = JSON.parse(stdout);
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].tool.driver.name).toBe("ctxpack");
    expect(sarif.runs[0].tool.driver.rules.map((rule: { id: string }) => rule.id)).toEqual([
      "ctxpack/openai-key",
    ]);
    expect(sarif.runs[0].results).toHaveLength(2);
    const first = sarif.runs[0].results[0];
    expect(first.ruleId).toBe("ctxpack/openai-key");
    expect(first.locations[0].physicalLocation.artifactLocation.uri).toBe("src/config.ts");
    expect(first.locations[0].physicalLocation.artifactLocation.uriBaseId).toBe("%SRCROOT%");
    expect(first.locations[0].physicalLocation.region.startLine).toBe(1);
    expect(
      sarif.runs[0].results.map(
        (result: { locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }) =>
          result.locations[0].physicalLocation.artifactLocation.uri,
      ),
    ).toContain("src/%C3%BC%20%C3%A7.ts");
    expect(stdout).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234567890ab");

    const limited = JSON.parse(capture(["secrets", root, "--sarif", "--limit", "1"]).stdout);
    expect(limited.runs[0].results).toHaveLength(1);
    expect(limited.runs[0].properties).toEqual({ hits: 2, truncated: true });

    expect(capture(["secrets", root, "--json", "--sarif"]).code).toBe(1);
  });

  it("caps hits with --limit and reports the remainder", () => {
    const root = project({ "a.ts": SECRET, "b.ts": SECRET, "c.ts": SECRET });
    const json = JSON.parse(capture(["secrets", root, "--json", "--limit", "2"]).stdout);
    expect(json.count).toBe(3);
    expect(json.hits).toHaveLength(2);
    expect(json.truncated).toBe(true);

    const human = capture(["secrets", root, "--limit", "1"]);
    expect(human.stdout).toContain("more hit(s) not shown");
  });

  it("exits 1 for a hit only with --fail-on-secrets", () => {
    const dirty = project({ "a.ts": SECRET });
    const clean = project({ "a.ts": "export const a = 1;\n" });
    expect(capture(["secrets", dirty]).code).toBe(0);
    expect(capture(["secrets", dirty, "--fail-on-secrets"]).code).toBe(1);
    expect(capture(["secrets", clean, "--fail-on-secrets"]).code).toBe(0);
  });

  it("composes include, ignore, and the config file", () => {
    const root = project({ "src/a.ts": SECRET, "src/b.ts": SECRET, "docs/c.md": SECRET });
    const include = capture(["secrets", root, "--json", "--include", "src/a.ts"]).stdout;
    expect(JSON.parse(include).hits.map((hit: { path: string }) => hit.path)).toEqual(["src/a.ts"]);

    const ignore = capture(["secrets", root, "--json", "--ignore", "src/**"]).stdout;
    expect(JSON.parse(ignore).hits.map((hit: { path: string }) => hit.path)).toEqual(["docs/c.md"]);

    writeFileSync(join(root, "ctxpack.config.json"), JSON.stringify({ include: ["docs/**"] }));
    const config = capture(["secrets", root, "--json"]).stdout;
    expect(JSON.parse(config).hits.map((hit: { path: string }) => hit.path)).toEqual(["docs/c.md"]);
  });

  it("reads --ignore-file", () => {
    const root = project({ "a.ts": SECRET, "b.ts": SECRET });
    const file = join(mkdtempSync(join(tmpdir(), "ctxpack-secrets-ignore-")), "ctx.ignore");
    writeFileSync(file, "b.ts\n");
    const { code, stdout } = capture(["secrets", root, "--json", "--ignore-file", file]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).hits.map((hit: { path: string }) => hit.path)).toEqual(["a.ts"]);
  });

  it("filters the scan to git changes", () => {
    const root = gitProject({
      "a.ts": "export const a = 1;\n",
      "b.ts": "export const b = 1;\n",
    });
    writeFileSync(join(root, "a.ts"), SECRET);
    writeFileSync(join(root, "b.ts"), SECRET);
    writeFileSync(join(root, "c.ts"), SECRET); // untracked
    git(root, "add", "b.ts");

    const paths = (argv: string[]): string[] =>
      JSON.parse(capture(argv).stdout).hits.map((hit: { path: string }) => hit.path);
    // --changed is --since HEAD: staged, unstaged, and untracked files.
    expect(paths(["secrets", root, "--json", "--changed"])).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(paths(["secrets", root, "--json", "--since", "HEAD"])).toEqual([
      "a.ts",
      "b.ts",
      "c.ts",
    ]);
    expect(paths(["secrets", root, "--json", "--staged"])).toEqual(["b.ts"]);
    expect(paths(["secrets", root, "--json", "--staged", "--since", "HEAD"])).toEqual(["b.ts"]);

    expect(scanSecrets({ root, since: "HEAD" }).hits.map((hit) => hit.path)).toEqual([
      "a.ts",
      "b.ts",
      "c.ts",
    ]);
    expect(scanSecrets({ root, staged: true }).hits.map((hit) => hit.path)).toEqual(["b.ts"]);
  });

  it("rejects git filters that cannot be combined or resolved", () => {
    const root = gitProject({ "a.ts": SECRET });
    expect(capture(["secrets", root, "--changed", "--since", "HEAD"]).code).toBe(1);
    expect(capture(["secrets", root, "--changed", "--staged"]).code).toBe(1);

    const plain = project({ "a.ts": SECRET });
    const notRepo = capture(["secrets", plain, "--changed"]);
    expect(notRepo.code).toBe(1);
    expect(notRepo.errors).toContain("not a git repository");

    const unknown = capture(["secrets", root, "--since", "nope"]);
    expect(unknown.code).toBe(1);
    expect(unknown.errors).toContain("unknown git revision: nope");
  });

  it("rejects bad options and unreadable roots", () => {
    const root = project({ "a.ts": SECRET });
    for (const limit of ["abc", "0", "5001", "1.5"]) {
      const result = capture(["secrets", root, "--limit", limit]);
      expect(result.code).toBe(1);
      expect(result.errors).toContain("--limit must be an integer between 1 and 5000");
    }
    expect(capture(["secrets", root, "--bogus"]).code).toBe(1);
    expect(capture(["secrets", root, "--include"]).code).toBe(1);
    expect(capture(["secrets", join(root, "missing")]).code).toBe(1);
    expect(capture(["secrets", root, "--json=1"]).code).toBe(1);
  });

  it("shows help", () => {
    const { code, stdout } = capture(["secrets", "--help"]);
    expect(code).toBe(0);
    expect(stdout).toContain("ctxpack secrets");
    expect(stdout).toContain("--sarif");
  });
});
