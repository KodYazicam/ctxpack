import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { diffSnapshots, formatDiff, readSnapshot, readSnapshotPair } from "../src/diff.js";
import { pack } from "../src/pack.js";
import { run } from "../src/cli.js";
import { diffContext } from "../src/mcp-tools.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-diff-"));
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
  process.stdout.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  console.error = (msg?: unknown) => {
    errors.push(String(msg ?? ""));
  };
  let code: number;
  try {
    code = run(argv);
  } finally {
    process.stdout.write = origWrite;
    console.error = origErr;
  }
  return { code, stdout: chunks.join(""), errors: errors.join("\n") };
}

describe("diffSnapshots ordering", () => {
  it("orders changes by code unit, not the runtime locale", () => {
    const file = (path: string) => ({ path, content: "x", tokens: 1, size: 1 });
    const before = { root: "before", tokens: 0, files: [] };
    const after = {
      root: "after",
      tokens: 0,
      files: ["A.txt", "a.txt", "a_b.txt", "a-b.txt", "ä.ts", "z.ts"].map(file),
    };
    const diff = diffSnapshots(before, after);
    expect(diff.added.map((change) => change.path)).toEqual([
      "A.txt",
      "a-b.txt",
      "a.txt",
      "a_b.txt",
      "z.ts",
      "ä.ts",
    ]);
  });
});

describe("readSnapshot", () => {
  it("packs a directory into a snapshot", () => {
    const root = project({ "b.ts": "export const b = 1;\n", "a.ts": "export const a = 1;\n" });
    const snapshot = readSnapshot(root);
    expect(snapshot.root).toBe(root);
    expect(snapshot.files.map((file) => file.path)).toEqual(["a.ts", "b.ts"]);
    expect(snapshot.tokens).toBe(snapshot.files.reduce((sum, file) => sum + file.tokens, 0));
  });

  it("reads a JSON pack written by the CLI", () => {
    const root = project({ "src/index.ts": "export const n = 1;\n", "README.md": "# demo\n" });
    const packFile = join(mkdtempSync(join(tmpdir(), "ctxpack-diff-json-")), "pack.json");
    writeFileSync(packFile, pack({ root, format: "json" }).output);
    const snapshot = readSnapshot(packFile);
    expect(snapshot.root).toBe(root);
    expect(snapshot.files.map((file) => file.path).sort()).toEqual(["README.md", "src/index.ts"]);
    expect(snapshot.files.every((file) => file.content.length > 0)).toBe(true);
  });

  it("leaves out the other side's pack when it lives inside the directory", () => {
    const root = project({ "a.ts": "export const a = 1;\n" });
    const packFile = join(root, "pack.json");
    writeFileSync(packFile, pack({ root, format: "json" }).output);
    // The plain snapshot sees the pack as an ordinary file; the pair reader
    // knows it is an input of the comparison.
    expect(readSnapshot(root).files.map((file) => file.path)).toContain("pack.json");
    const { before } = readSnapshotPair(root, packFile);
    expect(before.files.map((file) => file.path)).not.toContain("pack.json");
    // Two directories are left alone: one may legitimately contain the other.
    const nested = project({ "sub/inner.ts": "inner\n" });
    expect(readSnapshotPair(nested, join(nested, "sub")).before.files.map((f) => f.path)).toContain(
      "sub/inner.ts",
    );
  });

  it("reads every file by default and honours an explicit budget", () => {
    const files = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`f${i}.ts`, `export const v${i} = ${i};\n`.repeat(20)]),
    );
    const root = project(files);
    expect(readSnapshot(root).files).toHaveLength(5);
    expect(readSnapshot(root, { maxTokens: 60 }).files.length).toBeLessThan(5);
  });

  it("forwards walker filters to a directory side", () => {
    const root = project({
      "src/a.ts": "export const a = 1;\n",
      "src/a.test.ts": "export const t = 1;\n",
      "docs/b.md": "# b\n",
      "dist/bundle.js": "generated();\n",
    });
    const paths = (options: Parameters<typeof readSnapshot>[1]): string[] =>
      readSnapshot(root, options)
        .files.map((file) => file.path)
        .sort();

    expect(paths({ include: ["src/**"] })).toEqual(["src/a.test.ts", "src/a.ts"]);
    expect(paths({ ignore: ["*.test.ts", "docs/**"] })).toEqual(["src/a.ts"]);
    // dist/ is a built-in ignore: an include cannot bring it back, but
    // defaultIgnores: false can.
    expect(paths({ include: ["dist/**"] })).toEqual([]);
    expect(paths({ include: ["dist/**"], defaultIgnores: false })).toEqual(["dist/bundle.js"]);

    const truncated = readSnapshot(project({ "big.txt": "a".repeat(1000) }), {
      maxFileBytes: 10,
    }).files[0];
    expect(truncated.size).toBe(1000);
    expect(truncated.content).toContain("[truncated by ctxpack]");
  });

  it("rejects missing paths, malformed JSON, and non-pack JSON", () => {
    const root = project({ "a.ts": "a\n" });
    expect(() => readSnapshot(join(root, "missing"))).toThrow(/cannot read/);
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-diff-bad-"));
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "not json");
    expect(() => readSnapshot(bad)).toThrow(/invalid JSON/);
    const shape = join(dir, "shape.json");
    writeFileSync(shape, JSON.stringify({ files: [{ path: "x" }] }));
    expect(() => readSnapshot(shape)).toThrow(/needs string path and content/);
    writeFileSync(shape, JSON.stringify({ nope: true }));
    expect(() => readSnapshot(shape)).toThrow(/missing files array/);
    writeFileSync(shape, JSON.stringify([1, 2]));
    expect(() => readSnapshot(shape)).toThrow(/not a ctxpack JSON pack/);
  });

  it("rejects invalid token and size metadata, and fills in missing ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-diff-meta-"));
    const file = join(dir, "meta.json");
    for (const bad of [
      { files: [null] },
      { files: [{ path: "a", content: "x", tokens: -1 }] },
      { files: [{ path: "a", content: "x", tokens: "many" }] },
      // The MCP diff_context output schema declares integers; a fraction
      // would pass the old check and fail protocol output validation.
      { files: [{ path: "a", content: "x", tokens: 1.5 }] },
      { files: [{ path: "a", content: "x", size: -5 }] },
      { files: [{ path: "a", content: "x", size: "big" }] },
      { files: [{ path: "a", content: "x", size: 1.5 }] },
    ]) {
      writeFileSync(file, JSON.stringify(bad));
      expect(() => readSnapshot(file)).toThrow(/files\[0\]/);
    }
    writeFileSync(file, JSON.stringify({ files: [{ path: "a.ts", content: "const a = 1;\n" }] }));
    const [snapshot] = readSnapshot(file).files;
    expect(snapshot.tokens).toBeGreaterThan(0);
    expect(snapshot.size).toBe(13);
  });
});

describe("diffSnapshots", () => {
  it("classifies added, removed, changed, and unchanged files", () => {
    const before = project({ "keep.ts": "same\n", "change.ts": "one\n", "gone.ts": "gone\n" });
    const after = project({ "keep.ts": "same\n", "change.ts": "two\n", "new.ts": "new\n" });
    const diff = diffSnapshots(readSnapshot(before), readSnapshot(after));

    expect(diff.added.map((file) => file.path)).toEqual(["new.ts"]);
    expect(diff.removed.map((file) => file.path)).toEqual(["gone.ts"]);
    expect(diff.changed.map((file) => file.path)).toEqual(["change.ts"]);
    expect(diff.unchanged).toBe(1);
    expect(diff.before.files).toBe(3);
    expect(diff.after.files).toBe(3);
    expect(diff.fileDelta).toBe(0);
    expect(diff.changed[0].beforeTokens).toBeGreaterThan(0);
    expect(diff.changed[0].afterTokens).toBeGreaterThan(0);
  });

  it("reports an empty diff and formats it", () => {
    const root = project({ "a.ts": "a\n" });
    const diff = diffSnapshots(readSnapshot(root), readSnapshot(root));
    expect(diff.tokenDelta).toBe(0);
    expect(diff.unchanged).toBe(1);
    const text = formatDiff(diff);
    expect(text).toContain("delta   files=0  tokens≈0");
    expect(text).toContain("no changes");
  });

  it("sees a change beyond the truncation limit", () => {
    // 200 KB is the default per-file cap. Both files share the packed prefix
    // and even the total size, so only a full-file digest can tell them apart.
    const prefix = "const value = 42; // padded line\n".repeat(7000).slice(0, 200_000);
    const before = project({ "big.ts": `${prefix}// tail AAAA\n` });
    const after = project({ "big.ts": `${prefix}// tail BBBB\n` });
    const diff = diffSnapshots(readSnapshot(before), readSnapshot(after));
    expect(diff.changed.map((file) => file.path)).toEqual(["big.ts"]);
    expect(diff.unchanged).toBe(0);
    // The same truncated tree is still unchanged.
    expect(diffSnapshots(readSnapshot(before), readSnapshot(before)).unchanged).toBe(1);
    // Four 200 KB packs plus hashes: the default 5s timeout flakes when the
    // rest of the suite runs in parallel.
  }, 30_000);

  it("carries a digest only for truncated files", () => {
    const prefix = "const value = 42; // padded line\n".repeat(7000).slice(0, 200_000);
    const snapshot = readSnapshot(project({ "small.ts": "x\n", "big.ts": `${prefix}tail\n` }));
    expect(snapshot.files.find((file) => file.path === "small.ts")?.digest).toBeUndefined();
    expect(snapshot.files.find((file) => file.path === "big.ts")?.digest).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);

  it("reports a size-only change when neither side has a digest", () => {
    const file = (size: number) => ({ path: "a", content: "same", tokens: 1, size });
    const before = { root: "before", tokens: 0, files: [file(1)] };
    const after = { root: "after", tokens: 0, files: [file(2)] };
    expect(diffSnapshots(before, after).changed.map((change) => change.path)).toEqual(["a"]);
  });

  it("prefers the digest over identical truncated content", () => {
    const file = (digest: string) => ({ path: "a", content: "same", tokens: 1, size: 9, digest });
    const before = { root: "before", tokens: 0, files: [file("d1")] };
    const after = { root: "after", tokens: 0, files: [file("d2")] };
    expect(diffSnapshots(before, after).changed).toHaveLength(1);
    expect(diffSnapshots(before, before).unchanged).toBe(1);
  });

  it("escapes control characters in the formatted report", () => {
    const file = (path: string) => ({ path, content: "x", tokens: 1, size: 1 });
    const before = { root: "before\nroot", tokens: 1, files: [file("a\nb.ts")] };
    const after = { root: "after", tokens: 1, files: [file("c\td.ts")] };
    const report = formatDiff(diffSnapshots(before, after));
    expect(report).toContain("before  before\\nroot");
    expect(report).toContain("removed  a\\nb.ts");
    expect(report).toContain("added    c\\td.ts");
    // One entry is one line: the raw newline never reaches the report.
    expect(report).not.toContain("a\nb.ts");
  });
});

describe("ctxpack diff command", () => {
  it("prints a human report", () => {
    const before = project({ "a.ts": "one\n" });
    const after = project({ "a.ts": "two\n", "b.ts": "new\n" });
    const { code, stdout } = capture(["diff", before, after]);
    expect(code).toBe(0);
    expect(stdout).toContain("added    b.ts");
    expect(stdout).toContain("changed  a.ts");
    expect(stdout).toContain("unchanged 0 file(s)");
  });

  it("prints JSON with --json", () => {
    const before = project({ "a.ts": "one\n" });
    const after = project({ "a.ts": "two\n" });
    const { code, stdout } = capture(["diff", before, after, "--json"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.changed[0].path).toBe("a.ts");
    expect(parsed.before.files).toBe(1);
  });

  it("shows help", () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (msg?: unknown) => {
      logs.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run(["diff", "--help"]);
    } finally {
      console.log = orig;
    }
    expect(code).toBe(0);
    expect(logs.join("\n")).toContain("ctxpack diff");
  });

  it("treats paths after -- literally", () => {
    const { code, errors } = capture(["diff", "--", "-h", "-json"]);
    expect(code).toBe(1);
    expect(errors).toContain("cannot read");
    expect(errors).not.toContain("Unknown option");
  });

  it("rejects bad arguments and unreadable inputs", () => {
    const root = project({ "a.ts": "a\n" });
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-diff-cli-"));
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "not json");
    expect(capture(["diff"]).code).toBe(1);
    expect(capture(["diff", root]).code).toBe(1);
    expect(capture(["diff", root, root, "--bogus"]).code).toBe(1);
    expect(capture(["diff", root, join(root, "missing")]).code).toBe(1);
    expect(capture(["diff", root, bad]).code).toBe(1);
  });

  it("applies walker filters to directory sides", () => {
    const before = project({ "src/a.ts": "one\n", "docs/b.md": "# b\n", "gone.test.ts": "x\n" });
    const after = project({ "src/a.ts": "two\n", "docs/b.md": "# b2\n", "new.test.ts": "y\n" });

    const { code, stdout } = capture(["diff", before, after, "--include", "src/**", "--json"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.changed.map((change: { path: string }) => change.path)).toEqual(["src/a.ts"]);
    expect(parsed.added).toEqual([]);
    expect(parsed.removed).toEqual([]);
    expect(parsed.before.files).toBe(1);
    expect(parsed.after.files).toBe(1);

    // --ignore and --max-file-bytes reach both sides.
    const ignored = JSON.parse(
      capture(["diff", before, after, "--ignore", "docs/**", "--json"]).stdout,
    );
    expect(ignored.before.files).toBe(2);
    expect(ignored.after.files).toBe(2);

    // --ignore-file reaches both sides as well.
    const ignoreFile = join(mkdtempSync(join(tmpdir(), "ctxpack-diff-ignore-")), "ctx.ignore");
    writeFileSync(ignoreFile, "docs/**\n");
    const fromFile = JSON.parse(
      capture(["diff", before, after, "--ignore-file", ignoreFile, "--json"]).stdout,
    );
    expect(fromFile.before.files).toBe(2);
    expect(fromFile.after.files).toBe(2);

    // A flag that needs a value or a bad cap is rejected.
    expect(capture(["diff", before, after, "--include"]).code).toBe(1);
    expect(capture(["diff", before, after, "--max-file-bytes", "0"]).code).toBe(1);
    expect(capture(["diff", before, after, "--json=1"]).code).toBe(1);
  });

  it("exposes the filters through the MCP helper", () => {
    const before = project({ "src/a.ts": "one\n", "docs/b.md": "# b\n" });
    const after = project({ "src/a.ts": "two\n", "docs/b.md": "# b2\n" });
    const output = diffContext({ before, after, include: ["src/**"] });
    expect(output.diff.changed.map((change) => change.path)).toEqual(["src/a.ts"]);
    expect(output.report).toContain("changed  src/a.ts");
  });

  it("does not pack the JSON pack it is compared with", () => {
    const root = project({ "a.ts": "export const a = 1;\n", "README.md": "# demo\n" });
    const packFile = join(root, "pack.json");
    writeFileSync(packFile, pack({ root, format: "json" }).output);
    const { code, stdout } = capture(["diff", root, packFile]);
    expect(code).toBe(0);
    expect(stdout).toContain("no changes");
    expect(stdout).not.toContain("pack.json");
    // The MCP helper makes the same comparison.
    const output = diffContext({ before: root, after: packFile });
    expect(output.diff.added).toEqual([]);
    expect(output.diff.removed).toEqual([]);
    expect(output.diff.changed).toEqual([]);
  });

  it("still compares a directory nested in the other side", () => {
    const root = project({ "top.ts": "top\n", "sub/inner.ts": "inner\n" });
    const { code, stdout } = capture(["diff", root, join(root, "sub"), "--json"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    // The nested directory is real content of the outer side, not an input
    // to skip: its files still appear as removed.
    expect(parsed.removed.map((change: { path: string }) => change.path)).toContain("sub/inner.ts");
  });
});
