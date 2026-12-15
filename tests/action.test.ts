import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Run the composite action's own shell block with a stub `npx`, so input
 * parsing, boolean validation, and argument construction are exercised for
 * real without a network install. The stub records the CLI arguments and
 * writes a fake summary, which the action turns into step outputs.
 */
function runAction(inputs: Record<string, string>): {
  code: number;
  stderr: string;
  args: string[];
  outputs: string;
  summaryCreated: boolean;
} {
  const dir = mkdtempSync(join(tmpdir(), "ctxpack-action-"));
  const bin = join(dir, "bin");
  const runnerTemp = join(dir, "runner");
  const argsFile = join(dir, "args.txt");
  const summaryFile = join(dir, "summary.json");
  const githubOutput = join(dir, "github-output");
  mkdirSync(bin);
  mkdirSync(runnerTemp);
  writeFileSync(githubOutput, "");
  writeFileSync(
    join(bin, "npx"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      '[[ "$1" == "-y" ]] && shift',
      "shift  # package spec",
      'printf "%s\\n" "$@" > "$ARGS_FILE"',
      "for ((i = 0; i < $#; i++)); do",
      '  if [[ "${!i}" == "--summary" ]]; then',
      "    j=$((i + 1))",
      '    printf \'{"tokens":42,"files":7}\\n\' > "${!j}"',
      "  fi",
      "done",
    ].join("\n"),
  );
  chmodSync(join(bin, "npx"), 0o755);

  const action = readFileSync(join(process.cwd(), "action.yml"), "utf8").split(/\r?\n/);
  const start = action.findIndex((line) => /^\s+run: \|$/.test(line));
  if (start === -1) throw new Error("action.yml has no run block");
  const indent = action[start].match(/^(\s+)/)?.[1].length ?? 0;
  const script: string[] = [];
  for (const line of action.slice(start + 1)) {
    if (line.trim() !== "" && (line.match(/^(\s*)/)?.[1].length ?? 0) < indent + 2) break;
    script.push(line.slice(indent + 2));
  }

  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: process.env.HOME ?? "",
    GITHUB_OUTPUT: githubOutput,
    RUNNER_TEMP: runnerTemp,
    ARGS_FILE: argsFile,
    INPUT_PATH: ".",
    INPUT_OUT: "ctxpack.md",
    INPUT_MAX_TOKENS: "80000",
    INPUT_FORMAT: "markdown",
    INPUT_INCLUDE: "",
    INPUT_IGNORE: "",
    INPUT_MAX_FILE_BYTES: "",
    INPUT_REDACT: "true",
    INPUT_TREE: "true",
    INPUT_SUMMARY: summaryFile,
    INPUT_VERSION: "latest",
    ...inputs,
  };
  const result = spawnSync("bash", ["-c", script.join("\n")], { cwd: dir, env, encoding: "utf8" });
  return {
    code: result.status ?? 1,
    stderr: result.stderr,
    args: existsSync(argsFile) ? readFileSync(argsFile, "utf8").split("\n").filter(Boolean) : [],
    outputs: readFileSync(githubOutput, "utf8"),
    summaryCreated: existsSync(summaryFile),
  };
}

// The action block is bash; there is no bash on the Windows CI runner.
const itUnix = process.platform === "win32" ? it.skip : it;

describe("action.yml", () => {
  itUnix("passes the inputs to the CLI and exposes the summary as outputs", () => {
    const result = runAction({
      INPUT_INCLUDE: "src/**, README.md",
      INPUT_IGNORE: "**/*.test.ts",
      INPUT_MAX_FILE_BYTES: "1000",
    });
    expect(result.code).toBe(0);
    expect(result.args).toEqual([
      ".",
      "--max-tokens",
      "80000",
      "--format",
      "markdown",
      "--out",
      "ctxpack.md",
      "--max-file-bytes",
      "1000",
      "--include",
      "src/**",
      "--include",
      "README.md",
      "--ignore",
      "**/*.test.ts",
      "--summary",
      expect.stringContaining("ctxpack-summary."),
    ]);
    expect(result.outputs).toContain("tokens=42");
    expect(result.outputs).toContain("files=7");
    expect(result.summaryCreated).toBe(true);
  });

  itUnix("parses redact and tree case-insensitively, and rejects anything else", () => {
    const off = runAction({ INPUT_REDACT: "False", INPUT_TREE: "FALSE" });
    expect(off.args).toEqual(expect.arrayContaining(["--no-redact", "--no-tree"]));

    const on = runAction({ INPUT_REDACT: "TRUE", INPUT_TREE: "" });
    expect(on.args).not.toContain("--no-redact");
    expect(on.args).not.toContain("--no-tree");

    for (const bad of [{ INPUT_REDACT: "yes" }, { INPUT_TREE: "1" }]) {
      const result = runAction(bad);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("must be true or false");
      // The step must stop: no CLI call, no outputs, no summary.
      expect(result.args).toEqual([]);
      expect(result.outputs).toBe("");
      expect(result.summaryCreated).toBe(false);
    }
  });
});
