#!/usr/bin/env node
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, resolve, sep } from "node:path";
import { pack, splitPack, type OutputFormat, type PackPart } from "./pack.js";
import { changedFiles } from "./git.js";
import { loadConfig, resolveConfigPath, type CtxpackConfig } from "./config.js";
import { diffSnapshots, formatDiff, readSnapshotPair } from "./diff.js";
import { collectStats, formatStats } from "./stats.js";
import { scanSecrets, type ScanSecretsOutput } from "./mcp-tools.js";
import { formatSarif } from "./sarif.js";
import { splitIgnoreLinesBytes, type IgnorePattern } from "./gitignore.js";
import { combinePathFilters, readPathLists } from "./pathlist.js";
import { sameFile } from "./samefile.js";
import { invokedDirectly } from "./main.js";
import { packageVersion } from "./version.js";
import { displayPath, type SkippedPath } from "./walk.js";
import { escapeControlChars } from "./escape.js";

/**
 * An error message can quote a path, a config key, or a git stderr line from
 * the tree being packed. Escape control characters so it stays one line and
 * cannot drive the terminal.
 */
function errorLine(message: string): void {
  console.error(escapeControlChars(message));
}

function help(): string {
  return `
ctxpack — pack a codebase into LLM-ready context

Walks a git-aware tree, ranks the files a model actually needs (README,
package manifests, src/), stays under a token budget, and redacts
secret-like strings. Nothing is uploaded. There is no API key.

Usage:
  ctxpack [dir] [options]
  ctxpack mcp
  ctxpack diff <before> <after> [options]
  ctxpack stats [dir] [options]
  ctxpack secrets [dir] [options]

MCP:
  ctxpack mcp starts a stdio Model Context Protocol server for AI agents.
  Tools: pack_context, estimate_tokens, scan_secrets, diff_context,
  stats_context.

Diff:
  ctxpack diff compares two directories or JSON packs: added, removed, and
  changed files plus the token delta. --json prints the structured result.

Stats:
  ctxpack stats summarizes what a pack would contain: file count, bytes,
  estimated tokens, secret-like hits, a per-extension breakdown, and the
  largest files. --json prints the structured RepoStats object.

Secrets:
  ctxpack secrets lists secret-like strings with their path and line without
  writing a pack. --json prints the structured result; --fail-on-secrets makes
  it a CI gate.

Options:
  -o, --out <file>         Write to file instead of stdout
  -m, --max-tokens <n>     Token budget for the rendered output (default: 80000)
  -f, --format <fmt>       markdown | xml | json  (default: markdown)
      --redact             Redact secrets (default)
      --no-redact          Do not redact secrets (not recommended)
      --fail-on-secrets   Exit 1 when a secret-like string is in the output
      --no-fail-on-secrets
                           Do not fail on secrets (default)
      --tree               Include the repository tree (default)
      --no-tree            Skip the repository tree section
      --ignore <glob>      Extra ignore glob (repeatable)
      --ignore-file <file> Read extra ignore globs from a file (repeatable)
      --files-from <file>  Only pack the exact relative paths listed in a file
                           (repeatable; "-" reads stdin; NUL-separated detected)
      --include <glob>     Only include matching paths (repeatable; ! excludes)
      --no-default-ignores Disable built-in ignores (dist/, lockfiles, …)
      --default-ignores    Re-enable built-in ignores (default)
      --max-file-bytes <n> Truncate files larger than n bytes (default: 200000)
      --allow-secret-files
                           Pack .env and key files too (the secret-file
                           denylist is bypassed; handle the output as secret)
      --split-tokens <n>   Write out.1, out.2, … each at most n tokens (needs --out)
      --header <text>      Prepend a header or instruction to the output
      --config <file>      Load options from a JSON config
                           (default: ctxpack.config.json in [dir])
      --no-config          Ignore the config file
      --changed            Only pack files changed since HEAD
      --since <ref>        Only pack files changed since a git ref
      --staged             Only pack staged files (combine with --since)
      --dry-run            Print the keep/drop plan to stderr; write nothing
      --verbose            List kept, dropped, and skipped paths with reasons
                           on stderr
      --summary <file>     Write a JSON stats summary (files, tokens, redaction)
  -h, --help               Show this help
  -v, --version            Show version

Long options also accept --flag=value. Use -- before a path that starts with -.

Examples:
  ctxpack . -o prompt.md
  ctxpack ./src --max-tokens 12000 --format xml
  ctxpack . --include src/** --include README.md
  ctxpack . --dry-run --verbose

How ranking works:
  README, dependency manifests (package.json, pyproject.toml, Cargo.toml,
  go.mod, pom.xml, Gemfile, composer.json, *.csproj, Package.swift, …), then
  src/ and lib/, then index.*, build and tool config (Makefile, Dockerfile,
  tsconfig.json, …), and source files of every common language. Tests and
  docs rank lower. Large files are penalized so a 2 MB generated dump does not
  eat the budget.

How gitignore works:
  Built-in skips (node_modules, .git, dist, lockfiles) plus the root
  .gitignore plus every nested .gitignore. Secret files (.env, *.pem, *.key,
  id_rsa*, .npmrc, .netrc, credentials.json, …) are always skipped, whatever
  the ignore/include rules say; --allow-secret-files is the CLI escape hatch.
  Symlinks that leave the root or loop are skipped. .env.example / .env.sample /
  .env.template are kept.

License: MIT-0.
https://github.com/KodYazicam/ctxpack
`.trim();
}

function mcpHelp(): string {
  return `
ctxpack mcp — Model Context Protocol server

Usage:
  ctxpack mcp

Starts a stdio MCP server. stdout is reserved for the protocol; diagnostics
go to stderr. The server exposes:

  pack_context     Pack a repository into a token-budgeted, redacted context.
  estimate_tokens  Estimate the token cost of a text string.
  scan_secrets     Find secret-like values in a repository or text.
  diff_context     Compare two directories or JSON packs.
  stats_context    Summarize files, bytes, tokens, extensions, and secrets.

Example client configuration:

  {
    "mcpServers": {
      "ctxpack": {
        "command": "npx",
        "args": ["-y", "@kodyazicam/ctxpack", "mcp"]
      }
    }
  }

Runs locally. No network access, no API key, and no telemetry.
`.trim();
}

function diffHelp(): string {
  return `
ctxpack diff — compare two context snapshots

Usage:
  ctxpack diff <before> <after> [options]

Each side is either a directory (packed in memory without a token budget)
or a JSON pack written by \`ctxpack --format json\`.

Options:
      --json               Print the structured result
      --include <glob>     Only compare matching paths (repeatable; ! excludes)
      --ignore <glob>      Extra ignore glob (repeatable)
      --ignore-file <file> Read extra ignore globs from a file (repeatable)
      --max-file-bytes <n> Truncate files larger than n bytes
      --no-default-ignores Disable built-in ignores
      --default-ignores    Re-enable built-in ignores (default)
      --allow-secret-files Compare .env and key files too (bypasses the
                           secret-file denylist; handle the result as secret)
  -h, --help               Show this help

The walker options apply to directory sides; a JSON pack already carries
the filters it was written with.

Output:
  before / after / delta lines, then added, removed, and changed files
  (a file is changed when its packed content or size differs; a truncated
  file is compared by a digest of the whole file). --json prints the
  structured result instead.

Use -- before a path that starts with -.

Exit codes: 0 when the comparison succeeded, even when files differ;
1 for bad arguments or unreadable inputs.
`.trim();
}

function statsHelp(): string {
  return `
ctxpack stats — what would a pack contain?

Usage:
  ctxpack stats [dir] [options]

Prints file count, bytes, estimated tokens, and secret-like hits, plus a
per-extension breakdown and the largest files. It walks with the same
options as pack, so ignore rules, binary skipping, and truncation match.

Options:
      --json               Print the structured RepoStats object
      --top <n>            Entries in the largest-file list (default: 10)
      --include <glob>     Only scan matching paths (repeatable; ! excludes)
      --files-from <file>  Only scan the exact relative paths listed in a file
                           (repeatable; "-" reads stdin; NUL-separated detected)
      --ignore <glob>      Extra ignore glob (repeatable)
      --ignore-file <file> Read extra ignore globs from a file (repeatable)
      --max-file-bytes <n> Truncate files larger than n bytes
      --no-default-ignores Disable built-in ignores
      --default-ignores    Re-enable built-in ignores (default)
      --allow-secret-files Scan .env and key files too (bypasses the
                           secret-file denylist; handle the result as secret)
      --config <file>      Load options from a JSON config
                           (default: ctxpack.config.json in [dir])
      --no-config          Ignore the config file
      --changed            Only scan files changed since HEAD
      --since <ref>        Only scan files changed since a git ref
      --staged             Only scan staged files (combine with --since)
  -h, --help               Show this help

Exit codes: 0 on success; 1 for a missing root, an invalid --top, or a
bad option.
`.trim();
}

function secretsHelp(): string {
  return `
ctxpack secrets — find secret-like strings without packing

Usage:
  ctxpack secrets [dir] [options]

Walks the tree with the same ignore rules as pack (and the config file), then
prints one line per hit: path:line  kind  redacted-snippet. The snippet never
echoes the matched value.

Options:
      --json               Print the structured result
      --sarif              Print SARIF 2.1.0 for GitHub code scanning
      --limit <n>          Maximum hits to return (default: 500, max: 5000)
      --include <glob>     Only scan matching paths (repeatable; ! excludes)
      --ignore <glob>      Extra ignore glob (repeatable)
      --ignore-file <file> Read extra ignore globs from a file (repeatable)
      --files-from <file>  Only scan the exact relative paths listed in a file
                           (repeatable; "-" reads stdin; NUL-separated detected)
      --max-file-bytes <n> Truncate files larger than n bytes
      --no-default-ignores Disable built-in ignores
      --default-ignores    Re-enable built-in ignores (default)
      --allow-secret-files Scan .env and key files too (bypasses the
                           secret-file denylist; handle the result as secret)
      --fail-on-secrets    Exit 1 when at least one hit is found
      --changed            Only scan files changed since HEAD
      --since <ref>        Only scan files changed since a git ref
      --staged             Only scan staged files (combine with --since)
      --config <file>      Load options from a JSON config
                           (default: ctxpack.config.json in [dir])
      --no-config          Ignore the config file
  -h, --help               Show this help

Exit codes: 0 on success (even with hits, unless --fail-on-secrets); 1 for a
bad option, an unreadable root, or, with --fail-on-secrets, a hit.
`.trim();
}

interface Args {
  root: string;
  out?: string;
  maxTokens?: number;
  format?: OutputFormat;
  redact?: boolean;
  failOnSecrets?: boolean;
  tree?: boolean;
  ignore: string[];
  ignoreFiles: string[];
  include: string[];
  /** Path-list files; `-` reads stdin. */
  filesFrom: string[];
  defaultIgnores?: boolean;
  allowSecretFiles?: boolean;
  maxFileBytes?: number;
  splitTokens?: number;
  header?: string;
  config?: string;
  noConfig: boolean;
  since?: string;
  changed: boolean;
  staged: boolean;
  help: boolean;
  version: boolean;
  dryRun: boolean;
  verbose: boolean;
  summary?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    root: ".",
    ignore: [],
    ignoreFiles: [],
    include: [],
    filesFrom: [],
    noConfig: false,
    changed: false,
    staged: false,
    help: false,
    version: false,
    dryRun: false,
    verbose: false,
  };
  const rest = [...argv];
  let rootSet = false;
  let positionalOnly = false;
  let inline: string | undefined;
  const setRoot = (token: string): void => {
    if (rootSet) throw new Error(`unexpected argument: ${token}`);
    args.root = token;
    rootSet = true;
  };
  const value = (flag: string, allowDash = false): string => {
    if (inline !== undefined) {
      const current = inline;
      inline = undefined;
      if (current === "") throw new Error(`${flag} requires a value`);
      return current;
    }
    const next = rest.shift();
    // A flag-like token is almost always a forgotten value, not a path. It
    // used to be consumed silently (`-o --dry-run` wrote a file named
    // "--dry-run"). Use --flag=value or `--` for a real path starting with -.
    // `-` is the one exception: it means stdin for --files-from.
    if (next === undefined || next === "" || (next.startsWith("-") && !(allowDash && next === "-"))) {
      throw new Error(`${flag} requires a value`);
    }
    return next;
  };
  while (rest.length) {
    let token = rest.shift() as string;
    inline = undefined;
    if (positionalOnly) {
      setRoot(token);
      continue;
    }
    if (token === "--") {
      positionalOnly = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        inline = token.slice(eq + 1);
        token = token.slice(0, eq);
      }
    }
    switch (token) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "-v":
      case "--version":
        args.version = true;
        break;
      case "-o":
      case "--out":
        args.out = value(token);
        break;
      case "-m":
      case "--max-tokens":
        args.maxTokens = Number(value(token));
        break;
      case "-f":
      case "--format":
        args.format = value(token) as OutputFormat;
        break;
      case "--no-redact":
        args.redact = false;
        break;
      case "--redact":
        args.redact = true;
        break;
      case "--fail-on-secrets":
        args.failOnSecrets = true;
        break;
      case "--no-fail-on-secrets":
        args.failOnSecrets = false;
        break;
      case "--no-tree":
        args.tree = false;
        break;
      case "--tree":
        args.tree = true;
        break;
      case "--config":
        args.config = value(token);
        break;
      case "--no-config":
        args.noConfig = true;
        break;
      case "--ignore":
        args.ignore.push(value(token));
        break;
      case "--ignore-file":
        args.ignoreFiles.push(value(token));
        break;
      case "--include":
        args.include.push(value(token));
        break;
      case "--files-from":
        args.filesFrom.push(value(token, true));
        break;
      case "--no-default-ignores":
        args.defaultIgnores = false;
        break;
      case "--default-ignores":
        args.defaultIgnores = true;
        break;
      case "--allow-secret-files":
        args.allowSecretFiles = true;
        break;
      case "--max-file-bytes":
        args.maxFileBytes = Number(value(token));
        break;
      case "--split-tokens":
        args.splitTokens = Number(value(token));
        break;
      case "--header":
        args.header = value(token);
        break;
      case "--changed":
        args.changed = true;
        break;
      case "--since":
        args.since = value(token);
        break;
      case "--staged":
        args.staged = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--verbose":
        args.verbose = true;
        break;
      case "--summary":
        args.summary = value(token);
        break;
      default:
        if (token.startsWith("-")) {
          throw new Error(`Unknown option: ${token}`);
        }
        setRoot(token);
    }
    if (inline !== undefined) {
      throw new Error(`${token} does not take a value`);
    }
  }
  return args;
}

function runDiff(argv: string[]): number {
  const rest = [...argv];
  const paths: string[] = [];
  const include: string[] = [];
  const ignore: string[] = [];
  const ignoreFiles: string[] = [];
  let json = false;
  let positionalOnly = false;
  let maxFileBytes: number | undefined;
  let defaultIgnores: boolean | undefined;
  let allowSecretFiles = false;

  try {
    while (rest.length) {
      let token = rest.shift() as string;
      if (positionalOnly) {
        paths.push(token);
        continue;
      }
      if (token === "--") {
        positionalOnly = true;
        continue;
      }
      let inline: string | undefined;
      if (token.startsWith("--")) {
        const eq = token.indexOf("=");
        if (eq !== -1) {
          inline = token.slice(eq + 1);
          token = token.slice(0, eq);
        }
      }
      const take = (flag: string): string => {
        if (inline !== undefined) {
          const current = inline;
          inline = undefined;
          if (current === "") throw new Error(`${flag} requires a value`);
          return current;
        }
        const next = rest.shift();
        if (next === undefined || next === "" || next.startsWith("-")) {
          throw new Error(`${flag} requires a value`);
        }
        return next;
      };
      let takesValue = false;
      switch (token) {
        case "-h":
        case "--help":
          console.log(diffHelp());
          return 0;
        case "--json":
          json = true;
          break;
        case "--include":
          takesValue = true;
          include.push(take(token));
          break;
        case "--ignore":
          takesValue = true;
          ignore.push(take(token));
          break;
        case "--ignore-file":
          takesValue = true;
          ignoreFiles.push(take(token));
          break;
        case "--max-file-bytes":
          takesValue = true;
          maxFileBytes = Number(take(token));
          break;
        case "--no-default-ignores":
          defaultIgnores = false;
          break;
        case "--default-ignores":
          defaultIgnores = true;
          break;
        case "--allow-secret-files":
          allowSecretFiles = true;
          break;
        default:
          if (token.startsWith("-")) throw new Error(`Unknown option: ${token}`);
          paths.push(token);
      }
      if (inline !== undefined && !takesValue) throw new Error(`${token} does not take a value`);
    }
    if (paths.length !== 2) {
      throw new Error("diff requires exactly two paths: ctxpack diff <before> <after>");
    }
    if (maxFileBytes !== undefined && (!Number.isInteger(maxFileBytes) || maxFileBytes <= 0)) {
      throw new Error("--max-file-bytes must be a positive integer");
    }
    const options = {
      include,
      ignore: [...readIgnoreFiles(ignoreFiles), ...ignore],
      maxFileBytes,
      defaultIgnores,
      allowSecretFiles,
    };
    if (allowSecretFiles) warnSecretFiles();
    const { before, after } = readSnapshotPair(resolve(paths[0]), resolve(paths[1]), options);
    const diff = diffSnapshots(before, after);
    process.stdout.write(json ? `${JSON.stringify(diff, null, 2)}\n` : formatDiff(diff));
    return 0;
  } catch (error) {
    errorLine(`ctxpack diff: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function runStats(argv: string[]): number {
  const rest = [...argv];
  const include: string[] = [];
  const ignore: string[] = [];
  const ignoreFiles: string[] = [];
  const filesFrom: string[] = [];
  let json = false;
  let top: number | undefined;
  let root = ".";
  let rootSet = false;
  let maxFileBytes: number | undefined;
  let defaultIgnores: boolean | undefined;
  let allowSecretFiles = false;
  let configPath: string | undefined;
  let noConfig = false;
  let changed = false;
  let since: string | undefined;
  let staged = false;

  const take = (flag: string, inline: string | undefined, allowDash = false): string => {
    if (inline !== undefined) {
      if (inline === "") throw new Error(`${flag} requires a value`);
      return inline;
    }
    const next = rest.shift();
    if (next === undefined || next === "" || (next.startsWith("-") && !(allowDash && next === "-"))) {
      throw new Error(`${flag} requires a value`);
    }
    return next;
  };

  try {
    while (rest.length) {
      let token = rest.shift() as string;
      if (token === "--") {
        for (const path of rest) {
          if (rootSet) throw new Error(`unexpected argument: ${path}`);
          root = path;
          rootSet = true;
        }
        break;
      }
      let inline: string | undefined;
      if (token.startsWith("--")) {
        const eq = token.indexOf("=");
        if (eq !== -1) {
          inline = token.slice(eq + 1);
          token = token.slice(0, eq);
        }
      }
      let takesValue = false;
      switch (token) {
        case "-h":
        case "--help":
          console.log(statsHelp());
          return 0;
        case "--json":
          json = true;
          break;
        case "--top":
          takesValue = true;
          top = Number(take(token, inline));
          break;
        case "--include":
          takesValue = true;
          include.push(take(token, inline));
          break;
        case "--files-from":
          takesValue = true;
          filesFrom.push(take(token, inline, true));
          break;
        case "--ignore":
          takesValue = true;
          ignore.push(take(token, inline));
          break;
        case "--ignore-file":
          takesValue = true;
          ignoreFiles.push(take(token, inline));
          break;
        case "--max-file-bytes":
          takesValue = true;
          maxFileBytes = Number(take(token, inline));
          break;
        case "--no-default-ignores":
          defaultIgnores = false;
          break;
        case "--default-ignores":
          defaultIgnores = true;
          break;
        case "--allow-secret-files":
          allowSecretFiles = true;
          break;
        case "--config":
          takesValue = true;
          configPath = take(token, inline);
          break;
        case "--no-config":
          noConfig = true;
          break;
        case "--changed":
          changed = true;
          break;
        case "--since":
          takesValue = true;
          since = take(token, inline);
          break;
        case "--staged":
          staged = true;
          break;
        default:
          if (token.startsWith("-")) throw new Error(`Unknown option: ${token}`);
          if (rootSet) throw new Error(`unexpected argument: ${token}`);
          root = token;
          rootSet = true;
      }
      if (inline !== undefined && !takesValue) {
        throw new Error(`${token} does not take a value`);
      }
    }
  } catch (error) {
    errorLine((error as Error).message);
    return 1;
  }

  const resolved = resolve(root);
  let config: CtxpackConfig | undefined;
  let resolvedConfig: string | undefined;
  if (!noConfig) {
    try {
      resolvedConfig = resolveConfigPath(resolved, configPath);
      if (resolvedConfig) config = loadConfig(resolvedConfig);
    } catch (error) {
      errorLine(`ctxpack stats: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  let ignoreFilePatterns: IgnorePattern[];
  try {
    const configDir = resolvedConfig ? dirname(resolvedConfig) : resolved;
    ignoreFilePatterns = readIgnoreFiles([
      ...(config?.ignoreFiles ?? []).map((path) => resolve(configDir, path)),
      ...ignoreFiles,
    ]);
  } catch (error) {
    errorLine(`ctxpack stats: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  let listedPaths: string[] | undefined;
  try {
    listedPaths = readFilesFrom(config, resolvedConfig, resolved, filesFrom);
  } catch (error) {
    errorLine(`ctxpack stats: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (changed && since !== undefined) {
    console.error("--changed and --since are mutually exclusive");
    return 1;
  }
  if (changed && staged) {
    console.error("--changed and --staged are mutually exclusive");
    return 1;
  }
  const ref = changed ? "HEAD" : since;
  let onlyPaths: string[] | undefined;
  if (ref !== undefined || staged) {
    try {
      onlyPaths = changedFiles({ root: resolved, ref, staged });
    } catch (error) {
      errorLine(`ctxpack stats: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  // Both sources narrow each other: --since main --files-from list.txt packs
  // the listed files that also changed.
  onlyPaths = combinePathFilters(onlyPaths, listedPaths);

  try {
    if (allowSecretFiles) warnSecretFiles();
    const stats = collectStats({
      root: resolved,
      top,
      include: [...(config?.include ?? []), ...include],
      ignore: [...ignoreFilePatterns, ...(config?.ignore ?? []), ...ignore],
      maxFileBytes: maxFileBytes ?? config?.maxFileBytes,
      defaultIgnores: defaultIgnores ?? config?.defaultIgnores,
      allowSecretFiles,
      onlyPaths,
    });
    process.stdout.write(json ? `${JSON.stringify(stats, null, 2)}\n` : formatStats(stats));
    return 0;
  } catch (error) {
    errorLine(`ctxpack stats: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function formatSecrets(result: ScanSecretsOutput): string {
  const lines = [
    `root      ${displayPath(result.root ?? "<text>")}`,
    `files     ${result.scannedFiles}`,
    `secrets   ${result.count}`,
    "",
  ];
  if (result.hits.length === 0) {
    lines.push("no secret-like strings found");
  } else {
    for (const hit of result.hits) {
      lines.push(`${displayPath(hit.path)}:${hit.line}  ${hit.kind}  ${hit.snippet}`);
    }
    if (result.truncated) {
      lines.push("", "... more hit(s) not shown; raise --limit to see them");
    }
  }
  return lines.join("\n") + "\n";
}

function runSecrets(argv: string[]): number {
  const rest = [...argv];
  const include: string[] = [];
  const ignore: string[] = [];
  const ignoreFiles: string[] = [];
  const filesFrom: string[] = [];
  let json = false;
  let sarif = false;
  let failOnSecrets = false;
  let limit: number | undefined;
  let root = ".";
  let rootSet = false;
  let maxFileBytes: number | undefined;
  let defaultIgnores: boolean | undefined;
  let allowSecretFiles = false;
  let configPath: string | undefined;
  let noConfig = false;
  let changed = false;
  let since: string | undefined;
  let staged = false;

  const take = (flag: string, inline: string | undefined, allowDash = false): string => {
    if (inline !== undefined) {
      if (inline === "") throw new Error(`${flag} requires a value`);
      return inline;
    }
    const next = rest.shift();
    if (next === undefined || next === "" || (next.startsWith("-") && !(allowDash && next === "-"))) {
      throw new Error(`${flag} requires a value`);
    }
    return next;
  };

  try {
    while (rest.length) {
      let token = rest.shift() as string;
      if (token === "--") {
        for (const path of rest) {
          if (rootSet) throw new Error(`unexpected argument: ${path}`);
          root = path;
          rootSet = true;
        }
        break;
      }
      let inline: string | undefined;
      if (token.startsWith("--")) {
        const eq = token.indexOf("=");
        if (eq !== -1) {
          inline = token.slice(eq + 1);
          token = token.slice(0, eq);
        }
      }
      let takesValue = false;
      switch (token) {
        case "-h":
        case "--help":
          console.log(secretsHelp());
          return 0;
        case "--json":
          json = true;
          break;
        case "--sarif":
          sarif = true;
          break;
        case "--limit":
          takesValue = true;
          limit = Number(take(token, inline));
          break;
        case "--include":
          takesValue = true;
          include.push(take(token, inline));
          break;
        case "--files-from":
          takesValue = true;
          filesFrom.push(take(token, inline, true));
          break;
        case "--ignore":
          takesValue = true;
          ignore.push(take(token, inline));
          break;
        case "--ignore-file":
          takesValue = true;
          ignoreFiles.push(take(token, inline));
          break;
        case "--max-file-bytes":
          takesValue = true;
          maxFileBytes = Number(take(token, inline));
          break;
        case "--no-default-ignores":
          defaultIgnores = false;
          break;
        case "--default-ignores":
          defaultIgnores = true;
          break;
        case "--allow-secret-files":
          allowSecretFiles = true;
          break;
        case "--fail-on-secrets":
          failOnSecrets = true;
          break;
        case "--changed":
          changed = true;
          break;
        case "--since":
          takesValue = true;
          since = take(token, inline);
          break;
        case "--staged":
          staged = true;
          break;
        case "--config":
          takesValue = true;
          configPath = take(token, inline);
          break;
        case "--no-config":
          noConfig = true;
          break;
        default:
          if (token.startsWith("-")) throw new Error(`Unknown option: ${token}`);
          if (rootSet) throw new Error(`unexpected argument: ${token}`);
          root = token;
          rootSet = true;
      }
      if (inline !== undefined && !takesValue) {
        throw new Error(`${token} does not take a value`);
      }
    }
  } catch (error) {
    errorLine((error as Error).message);
    return 1;
  }

  if (changed && since !== undefined) {
    console.error("--changed and --since are mutually exclusive");
    return 1;
  }
  if (changed && staged) {
    console.error("--changed and --staged are mutually exclusive");
    return 1;
  }
  if (json && sarif) {
    console.error("--json and --sarif are mutually exclusive");
    return 1;
  }

  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0 || limit > 5_000)) {
    console.error("--limit must be an integer between 1 and 5000");
    return 1;
  }

  const resolved = resolve(root);
  let config: CtxpackConfig | undefined;
  let resolvedConfig: string | undefined;
  if (!noConfig) {
    try {
      resolvedConfig = resolveConfigPath(resolved, configPath);
      if (resolvedConfig) config = loadConfig(resolvedConfig);
    } catch (error) {
      errorLine(`ctxpack secrets: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  let ignoreFilePatterns: IgnorePattern[];
  try {
    const configDir = resolvedConfig ? dirname(resolvedConfig) : resolved;
    ignoreFilePatterns = readIgnoreFiles([
      ...(config?.ignoreFiles ?? []).map((path) => resolve(configDir, path)),
      ...ignoreFiles,
    ]);
  } catch (error) {
    errorLine(`ctxpack secrets: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  let listedPaths: string[] | undefined;
  try {
    listedPaths = readFilesFrom(config, resolvedConfig, resolved, filesFrom);
  } catch (error) {
    errorLine(`ctxpack secrets: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const ref = changed ? "HEAD" : since;
  try {
    if (allowSecretFiles) warnSecretFiles();
    const result = scanSecrets({
      root: resolved,
      include: [...(config?.include ?? []), ...include],
      ignore: [...ignoreFilePatterns, ...(config?.ignore ?? []), ...ignore],
      maxFileBytes: maxFileBytes ?? config?.maxFileBytes,
      defaultIgnores: defaultIgnores ?? config?.defaultIgnores,
      allowSecretFiles,
      since: ref,
      staged,
      files: listedPaths,
      limit,
    });
    const text = sarif
      ? formatSarif(result, packageVersion())
      : json
        ? `${JSON.stringify(result, null, 2)}\n`
        : formatSecrets(result);
    process.stdout.write(text);
    return failOnSecrets && result.count > 0 ? 1 : 0;
  } catch (error) {
    errorLine(`ctxpack secrets: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function warnSecretFiles(): void {
  console.error(
    "ctxpack: warning: --allow-secret-files bypasses the secret-file denylist; the output may contain .env files or private keys",
  );
}

/** Human-readable reason for a path the walker or the pack skipped. */
function describeSkip(skip: SkippedPath): string {
  switch (skip.reason) {
    case "ignored":
      return `ignored by ${skip.pattern === undefined ? "an ignore rule" : displayPath(skip.pattern)}`;
    case "secret":
      return "secret file";
    case "binary":
      return "binary";
    case "include":
      return "not in --include";
    case "only-paths":
      return "not in --files-from / --since";
    case "skip-path":
      return "output path";
    case "unreadable":
      return "unreadable";
    case "outside-root":
      return "outside the root";
    case "dangling":
      return "dangling symlink";
    case "seen":
      return "already visited (loop or duplicate)";
    case "not-file":
      return "not a regular file";
  }
}

function reportSkip(skip: SkippedPath): void {
  console.error(`skip    ${displayPath(skip.path)}  (${describeSkip(skip)})`);
}

export function run(argv: string[]): number {
  if (argv[0] === "diff") {
    return runDiff(argv.slice(1));
  }
  if (argv[0] === "stats") {
    return runStats(argv.slice(1));
  }
  if (argv[0] === "secrets") {
    return runSecrets(argv.slice(1));
  }
  if (argv[0] === "mcp") {
    const rest = argv.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      console.log(mcpHelp());
      return 0;
    }
    console.error("ctxpack mcp is a stdio server; run it directly as `ctxpack mcp`.");
    return 1;
  }
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    errorLine((error as Error).message);
    return 1;
  }
  if (args.help) {
    console.log(help());
    return 0;
  }
  if (args.version) {
    console.log(packageVersion());
    return 0;
  }
  if (args.allowSecretFiles) warnSecretFiles();
  const root = resolve(args.root);
  let config: CtxpackConfig | undefined;
  let configPath: string | undefined;
  if (!args.noConfig) {
    try {
      configPath = resolveConfigPath(root, args.config);
      if (configPath) config = loadConfig(configPath);
    } catch (error) {
      errorLine(`ctxpack: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  // Precedence: CLI flag > config file > default. Arrays concatenate.
  // Paths from the config are relative to the config file, not the cwd.
  const configDir = configPath ? dirname(configPath) : root;
  const maxTokens = args.maxTokens ?? config?.maxTokens ?? 80_000;
  const format = args.format ?? config?.format ?? "markdown";
  const redact = args.redact ?? config?.redact ?? true;
  const tree = args.tree ?? config?.tree ?? true;
  const failOnSecrets = args.failOnSecrets ?? config?.failOnSecrets ?? false;
  const defaultIgnores = args.defaultIgnores ?? config?.defaultIgnores ?? true;
  const out = args.out ?? (config?.out ? resolve(configDir, config.out) : undefined);
  const summaryFile =
    args.summary ?? (config?.summary ? resolve(configDir, config.summary) : undefined);
  // An output is a file: a trailing separator is a directory spelling that a
  // shell completion produces easily. Reject it before anything is packed or
  // written - a split would otherwise write `.1`, `.2`, ... inside the
  // directory, names its own stale-part cleanup can never find again.
  if (out !== undefined && hasTrailingSeparator(out)) {
    console.error("--out must name a file, not end with a path separator");
    return 1;
  }
  if (summaryFile !== undefined && hasTrailingSeparator(summaryFile)) {
    console.error("--summary must name a file, not end with a path separator");
    return 1;
  }
  // The other directory spelling: `-o .` has no trailing separator but names
  // one. A split derives its part names from --out, so it wrote `..1` beside
  // the directory instead of failing, and a --summary that is a directory
  // failed only after the parts were written. stat follows a link, like the
  // write: a link to a directory would fail with EISDIR too, while a dangling
  // link is fine (the write creates its target).
  for (const [flag, path] of [
    ["--out", out],
    ["--summary", summaryFile],
  ] as const) {
    if (path === undefined) continue;
    let isDirectory = false;
    try {
      isDirectory = statSync(path).isDirectory();
    } catch {
      // Nothing exists at the path yet: the write decides.
    }
    if (isDirectory) {
      console.error(`${flag} must name a file, not a directory`);
      return 1;
    }
  }
  const maxFileBytes = args.maxFileBytes ?? config?.maxFileBytes;
  const splitTokens = args.splitTokens ?? config?.splitTokens;
  const header = args.header ?? config?.header;
  let ignoreFilePatterns: IgnorePattern[];
  try {
    ignoreFilePatterns = readIgnoreFiles([
      ...(config?.ignoreFiles ?? []).map((path) => resolve(configDir, path)),
      ...args.ignoreFiles,
    ]);
  } catch (error) {
    errorLine(`ctxpack: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  let listedPaths: string[] | undefined;
  try {
    listedPaths = readFilesFrom(config, configPath, root, args.filesFrom);
  } catch (error) {
    errorLine(`ctxpack: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const include = [...(config?.include ?? []), ...args.include].filter(Boolean);
  const ignore = [...ignoreFilePatterns, ...(config?.ignore ?? []), ...args.ignore].filter(Boolean);

  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    console.error("--max-tokens must be a positive number");
    return 1;
  }
  if (!["markdown", "xml", "json"].includes(format)) {
    console.error("--format must be markdown, xml, or json");
    return 1;
  }
  if (maxFileBytes !== undefined && (!Number.isInteger(maxFileBytes) || maxFileBytes <= 0)) {
    console.error("--max-file-bytes must be a positive integer");
    return 1;
  }
  if (splitTokens !== undefined && (!Number.isFinite(splitTokens) || splitTokens <= 0)) {
    console.error("--split-tokens must be a positive number");
    return 1;
  }
  if (splitTokens !== undefined && out === undefined) {
    console.error("--split-tokens requires --out");
    return 1;
  }
  // The summary is written after the pack, so the same file would silently
  // replace the context file with the stats JSON. Compare the real files, not
  // the spellings: a symlink or a hard link defeats resolve() equality.
  if (out !== undefined && summaryFile !== undefined && sameFile(out, summaryFile)) {
    console.error("--out and --summary must point at different files");
    return 1;
  }
  if (args.changed && args.since !== undefined) {
    console.error("--changed and --since are mutually exclusive");
    return 1;
  }
  if (args.changed && args.staged) {
    console.error("--changed and --staged are mutually exclusive");
    return 1;
  }

  const ref = args.changed ? "HEAD" : args.since;
  let onlyPaths: string[] | undefined;
  if (ref !== undefined || args.staged) {
    try {
      onlyPaths = changedFiles({ root, ref, staged: args.staged });
    } catch (error) {
      errorLine(`ctxpack: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    if (args.verbose) {
      const scope = ref ? ` vs ${ref}` : "";
      errorLine(`changed ${onlyPaths.length} file(s)${scope}${args.staged ? " (staged)" : ""}`);
    }
  }
  // Both sources narrow each other: --since main --files-from list.txt packs
  // the listed files that also changed.
  onlyPaths = combinePathFilters(onlyPaths, listedPaths);
  if (args.verbose && listedPaths !== undefined) {
    console.error(`files-from ${listedPaths.length} path(s)`);
  }

  // Parts written by a previous split run: outputs, not source. They are
  // skipped from this pack even when it writes a single file, and a split run
  // removes the ones it did not rewrite. Only content that is recognizably
  // ctxpack output counts, so a user file with a numbered name is still packed.
  const staleParts =
    out !== undefined ? stalePartPaths(out).filter((path) => isCtxpackPart(path)) : [];

  let result: ReturnType<typeof pack>;
  try {
    result = pack({
      root,
      maxTokens,
      format,
      extraIgnore: ignore,
      include,
      defaultIgnores,
      allowSecretFiles: args.allowSecretFiles,
      onlyPaths,
      maxFileBytes,
      redact,
      tree,
      header,
      onSkip: args.verbose ? reportSkip : undefined,
      // Never pack the file we are about to write. Without this a second
      // `ctxpack . -o prompt.md` would include the first prompt.md in itself.
      // A split writes a series, so its previous parts are skipped as well.
      skipPaths: [out, summaryFile, ...staleParts]
        .filter((path): path is string => Boolean(path))
        .map((path) => resolve(path)),
    });
  } catch (error) {
    errorLine(`ctxpack: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const summary = `files=${result.files.length}  dropped=${result.dropped.length}  tokens≈${result.tokens}  redacted=${result.redactedCount}`;

  let split: { parts: PackPart[]; paths: string[] } | undefined;
  if (splitTokens !== undefined && out !== undefined) {
    try {
      const parts = splitPack(result.files, { root, maxTokens: splitTokens, format, tree, header, redact });
      split = { parts, paths: parts.map((part) => resolve(partPath(out, part.index))) };
    } catch (error) {
      errorLine(`ctxpack: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    if (summaryFile !== undefined && split.paths.some((path) => sameFile(path, summaryFile))) {
      console.error("--summary must not point at one of the split part files");
      return 1;
    }
  }

  // Every path this run will write, checked together before the first write:
  // a hard link shares its inode with another name, and the write would
  // silently replace that name's content too.
  if (!checkOutputLinks(split ? [...split.paths, summaryFile] : [out, summaryFile])) {
    return 1;
  }
  // A part name is derived from --out, not typed by the user: only a file that
  // is already a ctxpack part may be replaced.
  if (split && !checkSplitTargets(split.paths)) {
    return 1;
  }

  if (args.verbose || args.dryRun) {
    for (const file of result.files) {
      console.error(`keep    ${displayPath(file.path)}  tokens≈${file.tokens}`);
    }
    for (const file of result.dropped) {
      console.error(`drop    ${displayPath(file.path)}  tokens≈${file.tokens}`);
    }
  }

  // pack() already reports only the secrets that reached the output; a secret
  // in a file the budget dropped must not fail the guard or print a warning.
  const secretsInOutput = result.secrets;
  const reportSecrets = (): boolean => {
    if (secretsInOutput.length && redact) {
      console.error(`# redacted ${result.redactedCount} secret-like string(s)`);
    } else if (secretsInOutput.length) {
      console.error(`# warning: ${secretsInOutput.length} secret-like string(s) left in output`);
    }
    if (failOnSecrets && secretsInOutput.length > 0) {
      console.error(
        `# error: ${secretsInOutput.length} secret-like string(s) in the output (--fail-on-secrets)`,
      );
      return true;
    }
    return false;
  };

  if (args.dryRun) {
    if (split) {
      const plan = split;
      plan.parts.forEach((part, index) => {
        console.error(
          `part ${index + 1}/${plan.parts.length}  ${displayPath(plan.paths[index])}  files=${part.files.length}  tokens≈${part.tokens}`,
        );
      });
    }
    console.error(`dry-run  ${summary}`);
    return reportSecrets() ? 1 : 0;
  }

  if (split) {
    for (let index = 0; index < split.parts.length; index += 1) {
      const part = split.parts[index];
      const partPath = split.paths[index];
      if (!writeOutput(partPath, part.output)) return 1;
      console.error(
        `wrote ${displayPath(partPath)}  part ${index + 1}/${split.parts.length}  files=${part.files.length}  tokens≈${part.tokens}`,
      );
    }
    // A smaller series leaves the tail of the previous one behind. They are
    // outputs of this tool, but a same-named user file is not, so only a file
    // whose content is recognizably a ctxpack part is removed.
    const written = new Set(split.paths.map((path) => resolve(path)));
    for (const stale of staleParts) {
      if (written.has(stale) || !isCtxpackPart(stale)) continue;
      try {
        unlinkSync(stale);
        console.error(`removed ${displayPath(stale)}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errorLine(`ctxpack: cannot remove stale part ${stale}: ${message}`);
      }
    }
    console.error(`split  parts=${split.parts.length}  ${summary}`);
  } else if (out) {
    const outPath = resolve(out);
    if (!writeOutput(outPath, result.output)) return 1;
    console.error(`wrote ${displayPath(outPath)}  ${summary}`);
  } else {
    process.stdout.write(result.output);
    if (process.stdout.isTTY) {
      console.error(`\n# ${summary}`);
    }
  }

  // After the main output: a failed pack must not leave a summary that makes
  // the run look half-successful.
  if (summaryFile) {
    const summaryPath = resolve(summaryFile);
    const plan = split;
    const body = `${JSON.stringify(
      {
        root,
        files: result.files.length,
        dropped: result.dropped.length,
        tokens: result.tokens,
        redacted: result.redactedCount,
        format,
        kept: result.files.map((file) => ({ path: file.path, tokens: file.tokens })),
        ...(plan
          ? {
              parts: plan.parts.map((part, index) => ({
                path: plan.paths[index],
                files: part.files.length,
                tokens: part.tokens,
              })),
            }
          : {}),
      },
      null,
      2,
    )}\n`;
    if (!writeOutput(summaryPath, body)) return 1;
    console.error(`wrote ${displayPath(summaryPath)}`);
  }

  return reportSecrets() ? 1 : 0;
}

/**
 * Reject an output path that is one of several hard links to the same file.
 * `writeFileSync` truncates the inode, so writing one name replaces the
 * content of every other name too - a source file in the packed tree, the
 * config, or a copy the user meant to keep. A symlink is not rejected: its
 * target is unambiguous and writing through it is the documented behaviour.
 * `realpath` cannot unify hard links (there is no canonical name), which is
 * why the path-based exclusion in the walker misses them. Nothing is written
 * until every requested output passes this check.
 */
function checkOutputLinks(paths: Array<string | undefined>): boolean {
  let ok = true;
  for (const path of paths) {
    if (path === undefined) continue;
    const abs = resolve(path);
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      continue; // Nothing exists yet (or a dangling link): no shared inode.
    }
    if (!stat.isFile() || stat.nlink <= 1) continue;
    errorLine(
      `ctxpack: refusing to write ${displayPath(abs)}: it is a hard link (${stat.nlink} names for one file), so writing it would replace the other name's content too`,
    );
    ok = false;
  }
  return ok;
}

/**
 * A split writes derived names (`context.1.md`), not a path the user typed.
 * Replacing one is only safe when it is a part ctxpack wrote itself,
 * recognized by its document shape exactly like the stale-part cleanup: a
 * user file that happens to have the numbered name is both packed as source
 * and then silently overwritten by the write. Everything else - a user file,
 * a directory, a dangling or foreign symlink, a fifo - is refused before the
 * first part is written, so a failed check leaves the series untouched.
 */
function checkSplitTargets(paths: string[]): boolean {
  let ok = true;
  for (const path of paths) {
    try {
      lstatSync(path);
    } catch {
      continue; // Nothing there: the part is created.
    }
    let reusable = false;
    try {
      // Follow a link like the write would, but never read a non-file.
      reusable = statSync(path).isFile() && isCtxpackPart(path);
    } catch {
      reusable = false; // A dangling link points at nothing ctxpack wrote.
    }
    if (reusable) continue;
    errorLine(
      `ctxpack: refusing to write ${displayPath(path)}: it exists and is not a ctxpack part (rename or remove it, or choose another --out)`,
    );
    ok = false;
  }
  return ok;
}

function writeOutput(path: string, text: string): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errorLine(`ctxpack: cannot write ${path}: ${message}`);
    return false;
  }
}

/**
 * Lines from one or more ignore files, in order. They are compiled exactly
 * like `--ignore` globs; callers place them before the CLI globs so `--ignore`
 * keeps the last word. A missing file is an error: an ignore file that
 * silently contributes nothing would quietly pack what it was meant to hide.
 * The file is read as raw bytes, so a line that is not valid UTF-8 still
 * matches the same bytes in a file name, exactly like git.
 */
function readIgnoreFiles(paths: string[]): IgnorePattern[] {
  const patterns: IgnorePattern[] = [];
  for (const path of paths) {
    const abs = resolve(path);
    let data: Buffer;
    try {
      data = readFileSync(abs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`cannot read ignore file ${abs}: ${message}`);
    }
    // Same line rules as .gitignore, including CRLF and a final CR. A loop,
    // not push(...lines): an ignore file can hold more lines than the engine
    // accepts as call arguments.
    for (const line of splitIgnoreLinesBytes(data)) patterns.push(line);
  }
  return patterns;
}

/**
 * Exact paths from `--files-from` and config `filesFrom`, merged in order.
 * Config entries resolve relative to the config file (like `ignoreFiles` and
 * `out`); CLI entries resolve relative to the process cwd. `-` means stdin and
 * only the CLI can name it: a config entry is always a file path. Returns
 * `undefined` when no list was requested, because an empty list is a real
 * filter that keeps nothing.
 */
function readFilesFrom(
  config: CtxpackConfig | undefined,
  configPath: string | undefined,
  root: string,
  filesFrom: string[],
): string[] | undefined {
  const configDir = configPath ? dirname(configPath) : root;
  const paths = [
    ...(config?.filesFrom ?? []).map((path) => resolve(configDir, path)),
    ...filesFrom,
  ];
  return paths.length ? readPathLists(paths) : undefined;
}

/** `context.md` -> `context.3.md`; a file without an extension -> `context.3`. */
function partPath(out: string, index: number): string {
  const ext = extname(out);
  const base = ext ? out.slice(0, -ext.length) : out;
  return `${base}.${index}${ext}`;
}

/** True for a path that ends in a separator, i.e. one that names a directory. */
function hasTrailingSeparator(path: string): boolean {
  return path.endsWith(sep) || (sep === "\\" && path.endsWith("/"));
}

/**
 * Parts written by a previous split run. They are outputs, not source, so a
 * re-pack must skip them even when they sit inside the packed directory.
 * The pattern is exactly the name [partPath] writes: a canonical decimal
 * index, never zero-padded. A looser `\d+` also matched `context.01.md`, an
 * archived part that no run ever wrote, and the cleanup deleted it.
 */
function stalePartPaths(out: string): string[] {
  const dir = dirname(resolve(out));
  const ext = extname(out);
  const base = basename(out, ext);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const pattern = new RegExp(`^${escapeRegExp(base)}\\.([1-9]\\d*)${escapeRegExp(ext)}$`);
  return names.filter((name) => pattern.test(name)).map((name) => resolve(dir, name));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when a file is recognizably a part ctxpack wrote: the markdown
 * heading/attribution pair, the JSON generator field, or the XML generator
 * attribute. A stale part is removed after a smaller run, but a user file
 * that merely shares the numbered name - or mentions ctxpack in prose - is
 * not ours to delete, so each format is recognized by its document shape
 * instead of a substring anywhere in the text.
 */
export function isCtxpackPart(path: string): boolean {
  let text: string;
  try {
    // A part is a regular file, and only the name was matched so far. Reading
    // whatever carries the name is not safe: a FIFO blocks readFileSync
    // forever, and a device (or a symlink to one, which git can track) never
    // reaches EOF. lstat, not stat: a link is not a part this tool wrote, so
    // its target is never read or deleted.
    if (!lstatSync(path).isFile()) return false;
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  const head = text.trimStart();
  if (head.startsWith("{")) {
    // JSON: the generator is a top-level field of the document.
    try {
      const parsed = JSON.parse(head) as { generator?: unknown } | null;
      return typeof parsed === "object" && parsed !== null && parsed.generator === "ctxpack";
    } catch {
      return false;
    }
  }
  if (head.startsWith("<context")) {
    return /^<context\s+generator="ctxpack"(?:\s|>)/.test(head);
  }
  // Markdown: the fixed heading, a blank line, then the attribution line.
  // A --header puts arbitrary text before them, so the pair is searched for,
  // but the three lines must be exactly this structure.
  const lines = text.split("\n");
  for (let index = 0; index + 2 < lines.length; index += 1) {
    if (
      lines[index] === "# Context pack" &&
      lines[index + 1] === "" &&
      lines[index + 2].startsWith("Generated by [ctxpack](")
    ) {
      return true;
    }
  }
  return false;
}

function startMcp(): void {
  import("./mcp.js")
    .then(({ runMcpServer }) => {
      runMcpServer();
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      errorLine(`ctxpack mcp: ${message}`);
      console.error(
        "Install the optional MCP dependencies with: npm install @modelcontextprotocol/server zod",
      );
      process.exitCode = 1;
    });
}

/**
 * A closed output stream (the usual case: `ctxpack . | head`) raises EPIPE.
 * Node's default is an unhandled 'error' event with a stack trace; a CLI
 * should just stop. `exit` is injectable so the behaviour is unit-testable.
 */
export function trapBrokenPipe(
  stream: { on(event: "error", listener: (error: Error) => void): unknown },
  exit: (code: number) => void = process.exit,
): void {
  stream.on("error", (error) => {
    if ((error as NodeJS.ErrnoException).code === "EPIPE") {
      exit(0);
      return;
    }
    throw error;
  });
}

if (invokedDirectly(import.meta.url)) {
  trapBrokenPipe(process.stdout);
  trapBrokenPipe(process.stderr);
  const argv = process.argv.slice(2);
  if (argv[0] === "mcp" && !argv.includes("-h") && !argv.includes("--help")) {
    const rest = argv.slice(1);
    if (rest.length > 0) {
      errorLine(`ctxpack mcp: unexpected argument(s): ${rest.join(" ")}`);
      process.exitCode = 1;
    } else {
      startMcp();
    }
  } else {
    process.exitCode = run(argv);
  }
}
