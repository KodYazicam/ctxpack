import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The composite action is shell, so the only honest test is to run its script
 * with stubbed `npx` and a real `node`, then inspect the arguments it built.
 */
function actionScript(): string {
  const lines = readFileSync(new URL("../action.yml", import.meta.url), "utf8").split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "run: |");
  if (start === -1) throw new Error("action.yml has no run script");
  const indent = (lines[start].match(/^\s*/) as RegExpMatchArray)[0].length + 2;
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== "" && (line.match(/^\s*/) as RegExpMatchArray)[0].length < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

interface ActionRun {
  status: number | null;
  stderr: string;
  args: string[] | null;
  outputs: string;
  /** Temporary working directory of the run, for inspecting written files. */
  dir: string;
}

function runAction(overrides: Record<string, string> = {}): ActionRun {
  const dir = mkdtempSync(join(tmpdir(), "ctxpack-action-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const argsLog = join(dir, "args.log");
  const npx = join(bin, "npx");
  writeFileSync(
    npx,
    [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$@" > "$ARGS_LOG"',
      'summary=""',
      'prev=""',
      'for arg in "$@"; do',
      '  if [[ "$prev" == "--summary" ]]; then summary="$arg"; fi',
      '  prev="$arg"',
      "done",
      'printf \'{"tokens": 12, "files": 3}\\n\' > "$summary"',
      "",
    ].join("\n"),
  );
  chmodSync(npx, 0o755);
  const outputFile = join(dir, "github-output");
  writeFileSync(outputFile, "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ARGS_LOG: argsLog,
    GITHUB_OUTPUT: outputFile,
    RUNNER_TEMP: dir,
    INPUT_PATH: ".",
    INPUT_OUT: "ctxpack.md",
    INPUT_MAX_TOKENS: "80000",
    INPUT_FORMAT: "markdown",
    INPUT_INCLUDE: "",
    INPUT_IGNORE: "",
    INPUT_IGNORE_FILE: "",
    INPUT_FILES_FROM: "",
    INPUT_MAX_FILE_BYTES: "",
    INPUT_SPLIT_TOKENS: "",
    INPUT_HEADER: "",
    INPUT_CONFIG: "",
    INPUT_NO_CONFIG: "false",
    INPUT_SINCE: "",
    INPUT_CHANGED: "false",
    INPUT_STAGED: "false",
    INPUT_REDACT: "true",
    INPUT_TREE: "true",
    INPUT_FAIL_ON_SECRETS: "false",
    INPUT_SUMMARY: "",
    INPUT_VERSION: "latest",
    ...overrides,
  };
  const result = spawnSync("bash", ["-c", actionScript()], {
    cwd: dir,
    env,
    encoding: "utf8",
  });
  const readLog = (): string[] | null => {
    try {
      return readFileSync(argsLog, "utf8").trim().split("\n");
    } catch {
      return null;
    }
  };
  return {
    status: result.status,
    stderr: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    args: readLog(),
    outputs: readFileSync(outputFile, "utf8"),
    dir,
  };
}

describe("composite action", () => {
  it("passes the defaults and publishes the outputs", () => {
    const run = runAction();
    expect(run.status).toBe(0);
    expect(run.args).toContain("--max-tokens");
    expect(run.args).not.toContain("--no-redact");
    expect(run.args).not.toContain("--no-tree");
    expect(run.args).not.toContain("--fail-on-secrets");
    expect(run.outputs).toContain("tokens=12");
    expect(run.outputs).toContain("files=3");
  });

  it("maps false to --no-redact / --no-tree, case-insensitively", () => {
    const run = runAction({ INPUT_REDACT: "FALSE", INPUT_TREE: "False" });
    expect(run.status).toBe(0);
    expect(run.args).toContain("--no-redact");
    expect(run.args).toContain("--no-tree");
  });

  it("passes --split-tokens only when set", () => {
    const plain = runAction();
    expect(plain.args).not.toContain("--split-tokens");
    const split = runAction({ INPUT_SPLIT_TOKENS: "60000" });
    expect(split.status).toBe(0);
    expect(split.args).toContain("--split-tokens");
    expect(split.args).toContain("60000");
  });

  it("passes --header only when set", () => {
    const plain = runAction();
    expect(plain.args?.some((arg) => arg.startsWith("--header"))).toBe(false);
    const withHeader = runAction({ INPUT_HEADER: "Review this diff for bugs." });
    expect(withHeader.status).toBe(0);
    expect(withHeader.args).toContain("--header=Review this diff for bugs.");
  });

  it("passes a header that starts with a dash", () => {
    const run = runAction({ INPUT_HEADER: "- Review this diff" });
    expect(run.status).toBe(0);
    expect(run.args).toContain("--header=- Review this diff");
  });

  it("passes the git-aware filters only when set", () => {
    const plain = runAction();
    expect(plain.args).not.toContain("--since");
    expect(plain.args).not.toContain("--changed");
    expect(plain.args).not.toContain("--staged");

    const diff = runAction({ INPUT_SINCE: "origin/main", INPUT_STAGED: "TRUE" });
    expect(diff.status).toBe(0);
    const diffArgs = diff.args ?? [];
    const sinceAt = diffArgs.indexOf("--since");
    expect(sinceAt).toBeGreaterThanOrEqual(0);
    expect(diffArgs[sinceAt + 1]).toBe("origin/main");
    expect(diffArgs).toContain("--staged");
    expect(diffArgs).not.toContain("--changed");

    const changed = runAction({ INPUT_CHANGED: "true" });
    expect(changed.status).toBe(0);
    expect(changed.args).toContain("--changed");
    expect(changed.args).not.toContain("--staged");
  });

  it("treats an empty git filter boolean as false", () => {
    const run = runAction({ INPUT_CHANGED: "", INPUT_STAGED: "" });
    expect(run.status).toBe(0);
    expect(run.args).not.toContain("--changed");
    expect(run.args).not.toContain("--staged");
  });

  it("fails the step on an invalid git filter boolean", () => {
    for (const [key, value] of [
      ["INPUT_CHANGED", "yes"],
      ["INPUT_STAGED", "1"],
      ["INPUT_NO_CONFIG", "maybe"],
    ] as const) {
      const run = runAction({ [key]: value });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("must be true or false");
      expect(run.args).toBeNull();
    }
  });

  it("passes --fail-on-secrets when asked", () => {
    const run = runAction({ INPUT_FAIL_ON_SECRETS: "TRUE" });
    expect(run.status).toBe(0);
    expect(run.args).toContain("--fail-on-secrets");
  });

  it("treats an empty boolean input as its documented default", () => {
    const run = runAction({ INPUT_REDACT: "", INPUT_TREE: "", INPUT_FAIL_ON_SECRETS: "" });
    expect(run.status).toBe(0);
    expect(run.args).not.toContain("--no-redact");
    expect(run.args).not.toContain("--no-tree");
    expect(run.args).not.toContain("--fail-on-secrets");
  });

  it("fails the step on an invalid boolean instead of continuing", () => {
    for (const [key, value] of [
      ["INPUT_REDACT", "yes"],
      ["INPUT_TREE", "1"],
      ["INPUT_FAIL_ON_SECRETS", "maybe"],
    ] as const) {
      const run = runAction({ [key]: value });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("must be true or false");
      expect(run.args).toBeNull();
    }
  });

  it("fails when the summary would overwrite the pack", () => {
    const run = runAction({ INPUT_OUT: "ctxpack.md", INPUT_SUMMARY: "ctxpack.md" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("must be different files");
    expect(run.args).toBeNull();
  });

  it("hands an explicit summary path to the CLI instead of copying over it", () => {
    // The CLI compares the real files, so a summary that resolves to the pack
    // (a different spelling, a symlink, a hard link) is rejected there. A
    // post-run `cp` would bypass that check, so the path must reach the CLI.
    const run = runAction({ INPUT_SUMMARY: "summary.json" });
    expect(run.status).toBe(0);
    const args = run.args as string[];
    const summaryAt = args.indexOf("--summary");
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    expect(args[summaryAt + 1]).toBe("summary.json");
    expect(args.some((arg) => arg.includes("ctxpack-summary"))).toBe(false);
    expect(readFileSync(join(run.dir, "summary.json"), "utf8")).toContain('"tokens": 12');
    expect(run.outputs).toContain("tokens=12");
    expect(run.outputs).toContain("files=3");
    expect(run.outputs).toContain("summary=summary.json");
  });

  it("uses a temp summary for the outputs when no path is given", () => {
    const run = runAction();
    expect(run.status).toBe(0);
    const args = run.args as string[];
    const summaryAt = args.indexOf("--summary");
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    expect(args[summaryAt + 1]).toContain("ctxpack-summary");
    expect(run.outputs).toContain("tokens=12");
    expect(run.outputs).toContain("files=3");
    // The temp file is removed after its outputs are read.
    expect(readdirSync(run.dir).filter((name) => name.startsWith("ctxpack-summary"))).toEqual([]);
  });

  it("splits comma- and newline-separated globs", () => {
    const run = runAction({ INPUT_INCLUDE: "src/**, README.md", INPUT_IGNORE: "*.test.ts" });
    expect(run.status).toBe(0);
    const args = run.args as string[];
    expect(args.filter((arg) => arg.startsWith("--include="))).toHaveLength(2);
    expect(args).toContain("--include=src/**");
    expect(args).toContain("--include=README.md");
    expect(args).toContain("--ignore=*.test.ts");
  });

  it("passes a glob that starts with a dash", () => {
    const run = runAction({ INPUT_INCLUDE: "-generated/**", INPUT_IGNORE: "-*.tmp" });
    expect(run.status).toBe(0);
    expect(run.args).toContain("--include=-generated/**");
    expect(run.args).toContain("--ignore=-*.tmp");
  });

  it("passes --ignore-file entries", () => {
    const run = runAction({ INPUT_IGNORE_FILE: ".ctxignore, rules/extra.ignore" });
    expect(run.status).toBe(0);
    const args = run.args as string[];
    expect(args.filter((arg) => arg.startsWith("--ignore-file="))).toHaveLength(2);
    expect(args).toContain("--ignore-file=.ctxignore");
    expect(args).toContain("--ignore-file=rules/extra.ignore");
  });

  it("passes a config file, and --no-config wins over it", () => {
    const plain = runAction();
    expect(plain.args).not.toContain("--config");
    expect(plain.args).not.toContain("--no-config");

    const custom = runAction({ INPUT_CONFIG: "ci/ctxpack.json" });
    expect(custom.status).toBe(0);
    const customArgs = custom.args as string[];
    const configAt = customArgs.indexOf("--config");
    expect(configAt).toBeGreaterThanOrEqual(0);
    expect(customArgs[configAt + 1]).toBe("ci/ctxpack.json");

    const off = runAction({ INPUT_CONFIG: "ci/ctxpack.json", INPUT_NO_CONFIG: "TRUE" });
    expect(off.status).toBe(0);
    expect(off.args).toContain("--no-config");
    expect(off.args).not.toContain("--config");
  });

  it("passes --files-from entries", () => {
    const run = runAction({ INPUT_FILES_FROM: "pr-files.txt, generated/list.txt" });
    expect(run.status).toBe(0);
    const args = run.args as string[];
    expect(args.filter((arg) => arg.startsWith("--files-from="))).toHaveLength(2);
    expect(args).toContain("--files-from=pr-files.txt");
    expect(args).toContain("--files-from=generated/list.txt");
  });
});
