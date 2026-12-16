#!/usr/bin/env node
/**
 * Compare ctxpack with other codebase-to-context tools on the same tree.
 *
 *   npm run build
 *   node bench/run.mjs [target-dir]
 *
 * Every tool runs with its default-ish settings and writes one markdown/text
 * document. One warm-up run is discarded, then the median of three timed runs
 * is reported together with the output size and a shared cl100k token count.
 * Tools that are not installed are skipped, never faked.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = resolve(process.argv[2] ?? ".");
const cli = join(root, "dist", "cli.js");
if (!existsSync(cli)) {
  console.error("dist/cli.js is missing: run `npm run build` first.");
  process.exit(1);
}
const outDir = mkdtempSync(join(tmpdir(), "ctxpack-bench-"));
const RUNS = 3;

function runs(command, args = ["--version"], env = process.env) {
  const result = spawnSync(command, args, { stdio: "ignore", env });
  return !result.error && result.status === 0;
}

const pythonGitingest = runs("python3", ["-m", "gitingest", "--help"]);
const gitingestLocal = runs("gitingest", ["--help"]);
const repomixLocal = runs("repomix");
const repomixVersion = repomixLocal
  ? spawnSync("repomix", ["--version"], { encoding: "utf8" }).stdout.trim()
  : "1.19.0 (via npx)";

const TOOLS = [
  {
    name: "ctxpack",
    version: spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).stdout.trim(),
    command: (out) => [
      process.execPath,
      [cli, target, "--format", "markdown", "--max-tokens", "10000000", "-o", out],
    ],
  },
  {
    name: "repomix",
    version: repomixVersion,
    // A locally installed repomix is the honest measurement; npx adds its own
    // module resolution to every run, so the fallback is documented instead.
    command: (out) =>
      repomixLocal
        ? ["repomix", [target, "--style", "markdown", "--output", out, "--quiet"]]
        : ["npx", ["-y", "repomix@1.19.0", target, "--style", "markdown", "--output", out, "--quiet"]],
  },
  {
    name: "gitingest",
    version: pythonGitingest ? "python3 -m gitingest" : "gitingest",
    command: (out) =>
      pythonGitingest
        ? ["python3", ["-m", "gitingest", target, "-o", out]]
        : ["gitingest", [target, "-o", out]],
    enabled: pythonGitingest || gitingestLocal,
  },
  {
    name: "code2prompt",
    version: "v4.x",
    // It has no Linux arm64 release, so this entry is skipped on such hosts.
    command: (out) => ["code2prompt", [target]],
    stdout: true,
    enabled: runs("code2prompt", ["--version"]),
  },
];

let countTokens;
try {
  const tiktoken = createRequire(import.meta.url)("tiktoken");
  const encoder = tiktoken.get_encoding("cl100k_base");
  countTokens = (text) => encoder.encode(text).length;
} catch {
  const { estimateTokens } = await import(pathToFileURL(join(root, "dist", "tokens.js")).href);
  countTokens = estimateTokens;
}

function run(tool, out) {
  const [command, args] = tool.command(out);
  const started = process.hrtime.bigint();
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 30 });
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.error || result.status !== 0) {
    throw new Error(
      `${tool.name} failed (${result.status ?? result.error?.message}): ${(result.stderr ?? "").trim().slice(0, 200)}`,
    );
  }
  if (tool.stdout) writeFileSync(out, result.stdout ?? "");
  if (!existsSync(out)) throw new Error(`${tool.name} wrote no output`);
  return elapsed;
}

const rows = [];
for (const tool of TOOLS) {
  const out = join(outDir, `${tool.name}.md`);
  if (tool.enabled === false) {
    rows.push({ name: tool.name, skipped: "not installed" });
    continue;
  }
  try {
    run(tool, out); // warm-up: discard module cache and JIT noise
    const times = [];
    for (let i = 0; i < RUNS; i += 1) times.push(run(tool, out));
    times.sort((a, b) => a - b);
    const text = readFileSync(out, "utf8");
    rows.push({
      name: tool.name,
      version: tool.version,
      bytes: Buffer.byteLength(text),
      tokens: countTokens(text),
      ms: times[Math.floor(times.length / 2)],
    });
  } catch (error) {
    rows.push({ name: tool.name, skipped: error instanceof Error ? error.message : String(error) });
  }
}

const num = (value) => value.toLocaleString("en-US");
console.log(`target ${target}`);
console.log(`outputs ${outDir}\n`);
console.log("| Tool | Version | Output bytes | Tokens (cl100k) | Median time |");
console.log("| --- | --- | ---: | ---: | ---: |");
for (const row of rows) {
  if (row.skipped) {
    console.log(`| ${row.name} | — | — | — | skipped: ${row.skipped} |`);
  } else {
    console.log(
      `| ${row.name} | ${row.version} | ${num(row.bytes)} | ${num(row.tokens)} | ${(row.ms / 1000).toFixed(2)}s |`,
    );
  }
}
