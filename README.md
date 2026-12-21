<p align="center">
  <img src="assets/banner.svg" alt="ctxpack" width="100%">
</p>

<p align="center">
  <strong>Pack a codebase into LLM-ready context.</strong><br/>
  Respects nested <code>.gitignore</code>, budgets the <em>rendered</em> output, redacts secrets, never uploads anything.
</p>

<p align="center">
  <a href="https://github.com/KodYazicam/ctxpack/actions"><img src="https://img.shields.io/github/actions/workflow/status/KodYazicam/ctxpack/ci.yml?style=flat-square" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@kodyazicam/ctxpack"><img src="https://img.shields.io/npm/v/@kodyazicam/ctxpack?style=flat-square" alt="npm"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="Node">
  <img src="https://img.shields.io/badge/license-MIT--0-2ea44f?style=flat-square" alt="License">
  <img src="https://img.shields.io/badge/author-KodYazicam-0D0D0D?style=flat-square" alt="Author">
</p>

---

`ctxpack` walks a project, ranks the files a model actually needs (README, package manifests, `src/`), and writes a single prompt you can paste into ChatGPT, Claude, Copilot, Cursor, or a local model. The core CLI has **no required runtime dependencies**; the optional MCP server uses the official Model Context Protocol SDK. There is no API key and no network call.

```bash
npx @kodyazicam/ctxpack . -o prompt.md
```

Or install it globally:

```bash
npm install -g @kodyazicam/ctxpack
ctxpack . -o prompt.md
```

From another project, install the library:

```bash
npm install @kodyazicam/ctxpack
```

```ts
import { pack } from "@kodyazicam/ctxpack";
```

## Table of contents

- [Why it exists](#why-it-exists)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [MCP server for AI agents](#mcp-server-for-ai-agents)
- [GitHub Action](#github-action)
- [CLI reference](#cli-reference)
- [What is included / skipped](#what-is-included--skipped)
- [Gitignore, nested rules, and symlinks](#gitignore-nested-rules-and-symlinks)
- [Packing only what changed](#packing-only-what-changed)
- [Packing an explicit file list](#packing-an-explicit-file-list)
- [Configuration file](#configuration-file)
- [Comparing snapshots](#comparing-snapshots)
- [Repository stats](#repository-stats)
- [Token budget](#token-budget)
- [Splitting a large pack](#splitting-a-large-pack)
- [Secret redaction](#secret-redaction)
- [Markdown fences](#markdown-fences)
- [Output formats](#output-formats)
- [Library API](#library-api)
- [Examples](#examples)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [License](#license)

## Why it exists

Pasting a zip into a chat window dumps `node_modules`, lockfiles, binaries, and secrets. `ctxpack` does the boring part:

- skips gitignored files (root **and** nested `.gitignore`), binaries, lockfiles, and secret files (`.env`, keys, credentials; keeps `.env.example`)
- estimates tokens of the **rendered** pack (fences + tree + attribution count against the budget)
- redacts AWS, GitHub, OpenAI (`sk-` / `sk-proj-` / `sk-svcacct-`), Anthropic, Stripe, Slack, and PEM private keys
- emits **markdown**, **xml** (Anthropic-style), or **json**
- ranks README, dependency manifests, build files, and `src/` higher than tests and docs so the budget is spent on the files a model actually needs
- `--dry-run --verbose` prints the keep/drop plan and why each walked path was skipped, without writing a file

## Requirements

- Node.js **20+**
- A directory you can read (no network, no API key)

## Install

Global CLI:

```bash
npm install -g @kodyazicam/ctxpack
ctxpack . -o prompt.md
```

One-off use:

```bash
npx @kodyazicam/ctxpack . -o prompt.md
```

Library:

```bash
npm install @kodyazicam/ctxpack
```

From source:

```bash
git clone https://github.com/KodYazicam/ctxpack.git
cd ctxpack
npm ci
npm test
npm run build
node dist/cli.js . -o prompt.md
# optional: npm link   →  ctxpack --help
```

## Quick start

```bash
# whole repo, default 80k token budget, markdown
ctxpack . -o prompt.md

# see what would be kept without writing
ctxpack . --dry-run --verbose

# pack + a machine-readable stats file for CI or caching
ctxpack . -o prompt.md --summary stats.json

# only source, small chat model
ctxpack ./src --max-tokens 12000 -o chat.md

# Claude-style XML
ctxpack . --format xml -o claude.xml

# JSON for a pipeline
ctxpack . --format json -o context.json
```

Paste `prompt.md` into the model. The file starts with a repository tree of **kept** files, then one fenced block per file.

## MCP server for AI agents

`ctxpack` can run as a stdio [Model Context Protocol](https://modelcontextprotocol.io) server, so Claude Desktop, Claude Code, Cursor, and other MCP clients can call it as a tool:

```bash
ctxpack mcp
```

The server exposes five local-only tools:

| Tool | What it does |
| --- | --- |
| `pack_context` | Packs a repository into a token-budgeted, secret-redacted context document. Accepts `root`, `maxTokens`, `format`, `redact`, `tree`, `include`, `ignore`, `maxFileBytes`, `defaultIgnores`, `since`, `staged`, `files`, and `header`. |
| `estimate_tokens` | Estimates the token cost of a text string. |
| `scan_secrets` | Scans a directory or a text string for secret-like values and returns redacted snippets. Accepts `include`, `ignore`, `maxFileBytes`, `defaultIgnores`, `since`, `staged`, `files`, and `limit`. |
| `diff_context` | Compares two directories or JSON packs and returns added, removed, and changed files plus the token delta. Accepts `before`, `after`, `include`, `ignore`, `maxFileBytes`, and `defaultIgnores` (the filters apply to directory sides). |
| `stats_context` | Summarizes what a pack would contain without rendering it: files, bytes, tokens, secret-like hits, a per-extension breakdown, and the largest files. Accepts `root`, `top`, `include`, `ignore`, `maxFileBytes`, `defaultIgnores`, `since`, `staged`, and `files`. |

`defaultIgnores` only controls the noise list; secret files are always skipped, and no MCP tool has a bypass.

Example client configuration:

```json
{
  "mcpServers": {
    "ctxpack": {
      "command": "npx",
      "args": ["-y", "@kodyazicam/ctxpack", "mcp"]
    }
  }
}
```

For Claude Code:

```bash
claude mcp add ctxpack -- npx -y @kodyazicam/ctxpack mcp
```

The MCP command is optional: normal CLI and library use does not load the SDK. The MCP dependencies are installed by default; if you install with `--omit=optional`, install them explicitly with `npm install @modelcontextprotocol/server zod`.

## GitHub Action

The repository ships a composite action, so a workflow can build a context artifact in one step:

```yaml
- uses: actions/checkout@v7
- uses: KodYazicam/ctxpack@main
  id: ctx
  with:
    path: .
    out: ctxpack.md
    max-tokens: 60000
    include: |
      src/**
      README.md
    ignore: "**/*.test.ts"
- uses: actions/upload-artifact@v4
  with:
    name: ctxpack-context
    path: ctxpack.md
```

To review only what a pull request touches, scope the pack to the diff. On a `pull_request` event, `github.base_ref` is the target branch, and the checkout must contain it (`fetch-depth: 0`):

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- uses: KodYazicam/ctxpack@main
  with:
    since: origin/${{ github.base_ref }}
    header: "Review this diff for bugs."
    out: review.md
```

| Input | Default | Description |
| --- | --- | --- |
| `path` | `.` | Directory to pack |
| `out` | `ctxpack.md` | Output file |
| `max-tokens` | `80000` | Rendered token budget |
| `format` | `markdown` | `markdown`, `xml`, or `json` |
| `include` / `ignore` | empty | Comma- or newline-separated globs |
| `ignore-file` | empty | Comma- or newline-separated ignore files |
| `files-from` | empty | Comma- or newline-separated path-list files; only pack the paths they list |
| `max-file-bytes` | CLI default | Per-file truncation limit |
| `split-tokens` | empty | Split the output into numbered parts of at most this many tokens |
| `header` | empty | Text prepended to the pack, such as an instruction for the model |
| `config` | empty | Config file to load; empty uses `ctxpack.config.json` from the packed path |
| `no-config` | `false` | Ignore any config file |
| `since` | empty | Only pack files changed since a git ref (the checkout must contain it) |
| `changed` | `false` | Only pack files changed since `HEAD` |
| `staged` | `false` | Only pack staged files; combine with `since` to compare the index to a ref |
| `redact` / `tree` | `true` | Toggle redaction or the tree |
| `fail-on-secrets` | `false` | Fail the step when a secret-like string is in the packed output |
| `summary` | empty | Optional JSON summary path |
| `version` | `latest` | `@kodyazicam/ctxpack` version to run; pin it for reproducible workflows |

Outputs: `tokens`, `files`, and `summary`.

Like the CLI, the action loads `ctxpack.config.json` from the packed path unless `no-config` is true; `config` selects another file. Action inputs override config scalars, and `include` / `ignore` are concatenated with the config's arrays.

Secret files are always skipped by the action; there is no input to re-enable them.

## CLI reference

```text
ctxpack [dir] [options]
ctxpack mcp
ctxpack diff <before> <after> [options]
ctxpack stats [dir] [--json] [--top <n>]
ctxpack secrets [dir] [options]

  mcp                      Start the stdio MCP server (see above)
  diff <before> <after>    Compare two packs or directories (--json)
  stats [dir]              Summarize files, bytes, tokens, extensions, secrets
  secrets [dir]            List secret-like strings (path, line, kind)
  [dir]                    Root to walk (default: .)
  -o, --out <file>         Write to file (default: stdout)
  -m, --max-tokens <n>     Token budget of the rendered output (default: 80000)
  -f, --format <fmt>       markdown | xml | json  (default: markdown)
      --redact             Redact secrets (default)
      --no-redact          Keep secret-like strings (not recommended)
      --fail-on-secrets    Exit 1 when a secret-like string is in the output
      --no-fail-on-secrets Do not fail on secrets (default)
      --tree               Include the repository tree (default)
      --no-tree            Skip the repository tree section
      --ignore <glob>      Extra ignore glob (repeatable)
      --ignore-file <file> Read extra ignore globs from a file (repeatable)
      --include <glob>     Only include matching paths (repeatable)
      --files-from <file> Only pack paths listed in a file (repeatable; - is stdin)
      --no-default-ignores Disable built-in ignores (dist/, lockfiles, …)
      --default-ignores    Re-enable built-in ignores (default)
      --allow-secret-files Pack .env and key files too (bypasses the
                           secret-file denylist; handle the output as secret)
      --max-file-bytes <n> Truncate files larger than n bytes (default: 200000)
      --split-tokens <n>   Write out.1, out.2, … each at most n tokens (needs --out)
      --header <text>      Prepend a header or instruction to the output
      --config <file>      Load options from a JSON config
                           (default: ctxpack.config.json in [dir])
      --no-config          Ignore the config file
      --changed            Only pack files changed since HEAD
      --since <ref>        Only pack files changed since a git ref
      --staged             Only pack staged files (combine with --since)
      --dry-run            Print keep/drop to stderr; write nothing
      --verbose            List kept, dropped, and skipped paths with reasons
      --summary <file>     Write a JSON stats summary (files, tokens, redaction)
  -h, --help
  -v, --version            Reads version from package.json
```

Exit codes: `0` success, `1` bad flags or I/O errors that the CLI catches.

The `--out` and `--summary` files are never packed, even when they already exist inside the directory being packed: re-running `ctxpack . -o prompt.md` does not nest the previous output into the next one. They must also name different files: `--out` and `--summary` (or a split part and `--summary`) that resolve to one file, through a symlink or a hard link as well as a plain path, are rejected before anything is written, because the summary is written after the pack. An output that is a hard link to another file is rejected as well: writing it would replace the other name's content too, and that name can be a source file in the pack. A symlinked output is written through to its target, as before.

Status goes to **stderr** so you can pipe stdout:

```
wrote /tmp/prompt.md  files=42  dropped=8  tokens≈11840  redacted=2
```

## What is included / skipped

Always skipped:

| Path | Why |
| --- | --- |
| `node_modules/`, `.git/`, `dist/`, `build/`, `coverage/`, `.next/` | Noise |
| `.venv/`, `__pycache__/`, lockfiles (`package-lock.json`, `Cargo.lock`, `go.sum`, …) | Noise |
| `.env`, `.env.*` (except templates), `.envrc`, `*.pem`, `*.key`, `*.p12`, `*.p8`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*` (a `.pub` is a public key and is kept), `.npmrc`, `.netrc`, `.pypirc`, `.pgpass`, `.htpasswd`, `.git-credentials`, `credentials.json` | Secrets (hard denylist; symlink targets are checked too) |
| Binaries (png, pdf, wasm, fonts, archives) | Not text |

Always kept if present: `.env.example`, `.env.sample`, `.env.template`.

`--no-default-ignores` disables only the built-in noise list above (not `.gitignore` or `--ignore`, and not the secret-file denylist). Useful when you really want a generated `dist/` file or a lockfile: combine it with a narrow `--include`, e.g. `ctxpack . --include 'dist/bundle.js' --no-default-ignores`. Without a narrow include it will happily walk `node_modules/`. Secret files stay excluded whatever `defaultIgnores`, `--include`, `--ignore`, or a negation says; `--allow-secret-files` is the CLI-only escape hatch and prints a warning.

`--include src/** --include README.md` is a whitelist: only matching paths are packed. Include globs follow `.gitignore` semantics: `*.ts` matches at every depth, while a pattern containing `/` (`src/**/*.ts`, `docs/*.md`) is anchored to the root. `*`, `**`, `?`, and `[...]` character classes are supported, and `\` escapes a literal character. A `!` pattern excludes again; the last matching pattern wins and nothing is included by default, so `--include 'src/**' --include '!src/vendor/**'` packs `src` without `vendor`.

## Gitignore, nested rules, and symlinks

1. Built-in defaults (table above).
2. `.git/info/exclude` from the enclosing repository.
3. `.gitignore` files above the packed root, from the repository root down (packing `repo/packages/app` still honours `repo/.gitignore`).
4. The root `.gitignore`.
5. Every nested `.gitignore` (a `pkg/.gitignore` that lists `generated.ts` only applies under `pkg/`).
6. `--ignore` globs last (patterns from `--ignore-file` and config `ignoreFiles` come just before them, so `--ignore` keeps the last word).

Rules follow git's own semantics: a pattern without a slash (`*.log`) matches at any depth, a pattern with a slash (`docs/*.md`) is anchored to the `.gitignore` that contains it, and nested files only apply below their directory. Directory-only rules (`node_modules/`) skip the directory and everything inside it, but keep a *file* that happens to share the name. Negations (`!.env.example`) work. Ignored directories are pruned exactly like git: a negation cannot re-include a file below an excluded directory, but a directory a negation un-ignores is traversed normally. A whole segment of two or more asterisks (`**`, `***`) is a globstar (`a/**/b`, `**/x`); inside a segment (`a**b`) the asterisks are a regular `*` that does not cross `/`. Backslash escapes are honoured (`\!important.txt`, `\#notes.md`, `\*literal.txt`, and trailing `\ `), and `[...]` character classes match one byte (POSIX classes such as `[[:digit:]]` included). Matching works on the UTF-8 bytes of the path exactly like git's wildmatch: `?` and a class consume one byte, so `?.txt` does not match `é.txt` (two bytes) while `??.txt` does. An ignore file is read as raw bytes too, so a line that is not valid UTF-8 (a Latin-1 encoded name, say) still matches the same bytes in a file name, exactly like git. Matching is done with a bounded dynamic program, not a backtracking regex, so a hostile `.gitignore` cannot stall a pack. `.git` itself is never packed, even when a negation would re-include it.

Git also applies ignores from outside the packed directory, and ctxpack works the same way: `.git/info/exclude` and every `.gitignore` between the repository root and the packed root are loaded with their real path prefix (a linked worktree reads the shared `info/exclude` through `commondir`). Packing a directory that an ancestor ignores packs nothing, exactly like `git ls-files` from there. Global `core.excludesFile` is deliberately not read: output must not depend on the machine's home directory.

Symlinks are followed only when their real path stays inside the requested root; loops, dangling links, and links that escape the root are skipped, so a malicious or accidental link farm cannot hang or widen the walker. A directory reachable both directly and through a link is packed once, under its real path.

On POSIX a file name is an arbitrary byte string, but a JS string cannot carry bytes that are not valid UTF-8. Such a name is shown and addressed in git's C-style quoted form (`"bad\377name.txt"`) on every path surface (the pack tree, the reports, the JSON output, `--files-from`), and its content is packed normally: the walker keeps the raw bytes for the filesystem calls and quotes only the display form. `--files-from` accepts a raw NUL-separated list (`git ls-files -z`) and git's quoted lines alike, and `--since` reads git's raw path output, so such a file can be packed, filtered, and diffed like any other. Names that are valid UTF-8 but not ASCII are shown unchanged.

## Packing only what changed

Git-aware filters narrow the walk to a diff, which is what you want when a model reviews a pull request:

```bash
# everything changed on this branch
ctxpack . --since origin/main -o review.md
# working tree vs HEAD
ctxpack . --changed --verbose
# only what is in the index
ctxpack . --staged --format json
```

`--since <ref>` compares the working tree to any git ref and includes untracked, non-ignored files (new files matter most in a review). `--changed` is shorthand for `--since HEAD`. `--staged` compares the index instead, and can be combined with `--since` to compare the index to a ref. The diff is scoped to the packed directory, so packing one app inside a monorepo works. Ignore rules still apply, and `--include` / `--ignore` compose with the changed set. This shells out to the `git` binary; a root outside a repository or an unknown ref exits `1` with a clear message.

## Packing an explicit file list

`--files-from <file>` packs only the paths listed in a file, for when another tool decides the file set (a pull request, a review bot, `find`, a spreadsheet export):

```bash
# a PR file list, from git or the GitHub API
git diff --name-only origin/main... > pr-files.txt
ctxpack . --files-from pr-files.txt -o review.md

# NUL-separated names survive spaces and newlines
git ls-files -z | ctxpack . --files-from -

# repeatable, merged without duplicates
ctxpack . --files-from src.txt --files-from docs.txt
```

One path per line, relative to the packed directory and using `/` separators. A UTF-8 BOM, CRLF line endings, and blank lines are handled; `#` is an ordinary file-name character, not a comment, and spaces are not trimmed. NUL-separated input (`git ls-files -z`) is detected automatically, so a file name may contain a newline. `-` reads stdin and can be used once.

The list narrows, it does not force: `.gitignore` and the built-in ignores still apply, `--include` / `--ignore` compose with it, and a path that is binary or outside the walked tree contributes nothing. Combine with `--no-default-ignores` to reach a generated file. `--since` / `--changed` / `--staged` intersect with the list, so `ctxpack . --since main --files-from pr-files.txt` is exactly the review files that also changed. An empty list keeps nothing (it is an explicit filter, not "no filter"), and a list file that cannot be read is an error. `ctxpack stats` and `ctxpack secrets` accept the flag too.

## Configuration file

Commit `ctxpack.config.json` to the root you pack and the CLI picks it up automatically:

```json
{
  "$schema": "https://raw.githubusercontent.com/KodYazicam/ctxpack/main/ctxpack.schema.json",
  "maxTokens": 40000,
  "format": "xml",
  "out": "context.xml",
  "tree": false,
  "include": ["src/**", "README.md"],
  "ignore": ["**/*.test.ts"],
  "ignoreFiles": [".ctxignore"],
  "filesFrom": ["review-files.txt"],
  "maxFileBytes": 100000
}
```

Supported keys: `maxTokens`, `format`, `out`, `summary`, `tree`, `redact`, `failOnSecrets`, `defaultIgnores`, `include`, `ignore`, `ignoreFiles`, `filesFrom`, `maxFileBytes`, `splitTokens`, `header`. `$schema` is accepted too: it is not an option, only an editor hint.

- CLI flags win over config values; `include` and `ignore` arrays are concatenated (config first).
- `out` and `summary` from the config are resolved relative to the config file, not the current directory.
- `ignoreFiles` lists extra ignore files, resolved relative to the config file. Their lines follow the same rules as `.gitignore` (comments, blanks, negations, escapes) and are applied before `--ignore` globs, so `--ignore` keeps the last word. A file that cannot be read is an error, never a silent skip.
- `filesFrom` lists path-list files, resolved relative to the config file; entries inside them are relative to the packed root. They are merged with `--files-from` (config first) exactly like `ignoreFiles` merges with `--ignore-file`. The `-` stdin form is CLI-only: a config entry is always a file path.
- Use `--config <file>` for a different file, or `--no-config` to ignore it.
- The file is validated: unknown keys, wrong types, invalid JSON, or bad values exit `1` with the file name in the message. Editors can validate it against [`ctxpack.schema.json`](./ctxpack.schema.json), which is also published with the package and importable as `@kodyazicam/ctxpack/ctxpack.schema.json`.

## Comparing snapshots

`ctxpack diff <before> <after>` compares two context snapshots and reports which files were added, removed, or changed, plus the token delta:

```bash
ctxpack diff ./before ./after
ctxpack diff old-pack.json new-pack.json --json
ctxpack diff -- ./before ./-after
ctxpack diff ./before ./after --include 'src/**' --ignore '**/*.test.ts'
```

Each side is a directory (packed in memory without a token budget, so every file is compared) or a JSON pack written by `ctxpack --format json`. When one side is a directory and the other is a JSON pack inside it, the pack file itself is not packed into the directory side: it is an input of the comparison, not part of the tree (two directories are left alone, since one may legitimately contain the other). The walker filters (`--include`, `--ignore`, `--ignore-file`, `--max-file-bytes`, `--no-default-ignores`) apply to directory sides; a JSON pack already carries the filters it was written with. The same comparison is available to agents as the `diff_context` MCP tool, with the same inputs. A file counts as changed when its packed content or size differs; a truncated file is compared by a digest of the whole file, so an edit past the per-file cap is still detected. Token totals are the sum of per-file estimates so both input kinds are comparable. `--json` emits the structured result for CI. Use `--` before a path that starts with `-`. The exit code is `0` when the comparison succeeds (with or without differences) and `1` for bad arguments or unreadable inputs.

## Repository stats

Before packing, `ctxpack stats` tells you what you are dealing with:

```bash
ctxpack stats .
ctxpack stats ./src --top 5
ctxpack stats . --json > stats.json
# only the files in a pull request, exactly like pack --since
ctxpack stats . --since origin/main
```

```text
root      /repo
files     123
bytes     456789
tokens≈   12345
secrets   2

by extension:
  .ts    80 files   300000 bytes   tokens≈8000
  .md    12 files    20000 bytes   tokens≈1200

largest files:
  tokens≈5000   50000 bytes   src/big.ts
```

It walks with the same options as `pack` (`--include`, `--ignore`, `--max-file-bytes`, `--no-default-ignores`, `--changed` / `--since` / `--staged`, and the config file), so ignore rules, binary skipping, truncation, and git-aware scoping match exactly. `--changed` is shorthand for `--since HEAD`, `--staged` compares the index, and the two can be combined to compare the index to a ref. `bytes` is the on-disk size; `tokens≈` is estimated from the packed (possibly truncated) content; `secrets` counts secret-like hits. `--json` prints the structured `RepoStats` object, and the library exports `collectStats()` and `formatStats()`.

## Token budget

Tokens are an **estimate** (cl100k-ish heuristic). The fallback weights ASCII source at roughly four characters per token and gives non-English text a higher per-character cost (CJK the highest), so Turkish, Cyrillic, Arabic, or Japanese files are not silently under-budgeted. If you `npm i tiktoken` next to ctxpack, `estimateTokens` uses a real tiktoken encoder (gpt-4o's `o200k_base` when the bundled model table knows it, otherwise `cl100k_base`); the package stays optional so the core CLI has no required deps. The MCP SDK and `zod` are also optional and only loaded by `ctxpack mcp`. The budget is applied to the **rendered** output: file contents, fences, headings, attribution, JSON punctuation, and the repository tree. After ranking, the pack is trimmed until it fits, so `result.tokens` never exceeds `--max-tokens` unless the header and the generated intro alone are larger than the budget.

`--header <text>` (config `header`, Action `header`, MCP `header`) prepends your own instruction or note to the pack: raw text before the generated intro in markdown, a `<header>` element in XML, and a `header` field in JSON. It counts against the same budget, and it is redacted like file content: a token pasted into an instruction is replaced with `[REDACTED]`, and `--fail-on-secrets` still stops on it (each split part redacts the header too).

Priority (high → low): README, dependency manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `pom.xml`, `Gemfile`, `composer.json`, `*.csproj`, `Package.swift`, …), `src/` / `lib/`, `index.*`, build and tool config (`Makefile`, `Dockerfile`, `tsconfig.json`, …), source extensions, then tests/docs. Large files are penalized. When the budget is full, remaining files go to `dropped`. The tree lists **kept** files only; `--verbose` lists drops and the reason every other path was skipped.

A file larger than 200 KB is truncated in the pack with `/* [truncated by ctxpack] */`. Use `--max-file-bytes <n>` to change the limit; truncation never splits a multi-byte UTF-8 character, and when a newline falls in the second half of the limit it ends on that complete line instead of mid-line (a single-line file keeps the byte-boundary cut, so a minified bundle still keeps almost all of its bytes).

`--dry-run` writes nothing at all: no output file, and no `--summary` file either.

## Splitting a large pack

A model window is smaller than a big repository, so a pack can be written as a series instead of one file:

```bash
ctxpack . --max-tokens 400000 --split-tokens 60000 -o context.md
```

`--out` names the series: this writes `context.1.md`, `context.2.md`, … and no `context.md`. Every part is a complete pack (header, tree of its own files, attribution) within its own `--split-tokens` budget, in every format, so each one can be pasted on its own. `--max-tokens` still caps the whole pack, files keep their rank order, and a single file larger than the part budget gets a part to itself instead of being dropped. The JSON `--summary` lists the parts under `parts`, `--dry-run` prints the plan, and parts from a previous run are never packed into the next one, even when it writes a single file. Once the new series is written, the tail of a previous, larger series is removed (only files whose content is recognizably ctxpack output; a same-named user file is left alone).

## Secret redaction

On by default. Patterns:

- AWS access keys (`AKIA…` / `ASIA…`)
- GitHub tokens (`ghp_`, `gho_`, `github_pat_`)
- GitLab tokens (`glpat-`, `glptt-`, `glrt-`, `gloas-`, `gldt-`, `glsoat-`, `glcbt-`, `glft-`, `glimt-`)
- HashiCorp Vault tokens (`hvs.`, `hvb.`, `hvr.`)
- OpenAI-like keys (`sk-` 32+, `sk-proj-…`, `sk-svcacct-…`)
- Anthropic (`sk-ant-…`)
- Hugging Face tokens (`hf_…`)
- OpenRouter keys (`sk-or-v1-…`) and Perplexity keys (`pplx-…`)
- Stripe secret (`sk_live_`) and restricted (`rk_live_`) keys, and `whsec_` webhook secrets (a publishable `pk_live_` key is not a secret)
- SendGrid keys (`SG.…`)
- Slack tokens (`xox…`, `xapp…`) and `hooks.slack.com` webhook URLs
- Google API keys (`AIza…`) and OAuth client secrets (`GOCSPX-…`)
- DigitalOcean, Supabase, Linear, Groq, Replicate, Databricks, and Doppler
  tokens; Tailscale keys (`tskey-…`) and age secret keys (`AGE-SECRET-KEY-…`)
- Telegram bot tokens (`123456:AA…`)
- npm access tokens (`npm_…`)
- Discord bot tokens (`M…` / `N…`) and webhook URLs
- PyPI tokens (`pypi-AgEIcHlwaS5vcmc…`)
- Postman API keys (`PMAK-…`)
- Shopify access tokens (`shpat_`, `shpca_`, `shppa_`, `shpss_`)
- Twilio API keys (`SK` + hex)
- Azure Storage account keys (`AccountKey=…`) and SAS keys (`SharedAccessKey=…`)
- PEM private keys
- Generic secret-named assignments, quoted or unquoted (`password=`,
  `DB_PASSWORD=`, `password: …` in YAML, `"api_key": "…"`, `token: "…"`, and
  camelCase names such as `dbPassword`, `accessToken`, `clientSecret`,
  `stripeApiKey`); the value must be at least 8 characters
- URL credentials (`postgres://user:<password>@host`): only the password is
  redacted
- `Authorization: Basic …` and `Authorization: Bearer …` headers

Placeholders are left alone: `changeme`, `your_*`, `<...>`, `${...}`,
`process.env.*`, and `xxxx`.

Use `--no-redact` only on a machine you trust. The CLI still prints a warning if matches were found. See [SECURITY.md](./SECURITY.md).

Redaction is regex-based and the filename denylist only knows common names. A secret split across strings, assembled at runtime, or deliberately obfuscated can still get through, and an unusual secret filename is only covered by content redaction. Values shorter than 8 characters, multi-word unquoted values, and unquoted expressions such as `password=getPassword()` are not redacted, and a camelCase name that ends in a sensitive word but is a count or a cursor (`maxToken`, `nextPageToken`) is deliberately left alone. If a file must never leave the machine, `--ignore` it.

To see where secret-like values are without writing a pack, run `ctxpack secrets [dir]` (the CLI counterpart of the MCP `scan_secrets` tool):

```bash
ctxpack secrets .
ctxpack secrets ./src --include 'src/**' --ignore '*.test.ts'
ctxpack secrets . --json > secrets.json
ctxpack secrets . --fail-on-secrets   # exit 1 when anything is found
ctxpack secrets . --since origin/main  # only what a pull request touches
```

It walks with the same ignore rules as pack and prints `path:line  kind  snippet` with the matched value already redacted. `--limit <n>` caps the returned hits (default 500, max 5000), and `--fail-on-secrets` turns it into a pre-commit or CI gate. `--changed`, `--since <ref>`, and `--staged` narrow the scan to a git diff exactly like pack (the MCP `scan_secrets` tool takes `since` and `staged` too). The exit code is `0` on success, even with hits, unless `--fail-on-secrets` is set; `1` means a bad option, an unreadable root, or a hit under that flag.

`--sarif` prints SARIF 2.1.0 instead of text or `--json`, for GitHub code scanning:

```yaml
- run: npx @kodyazicam/ctxpack secrets . --sarif > ctxpack.sarif
  # add --fail-on-secrets to fail the job as well
- uses: github/codeql-action/upload-sarif@v4
  if: always()
  with:
    sarif_file: ctxpack.sarif
```

Each hit becomes a result with its kind, percent-encoded path, and line; the document never contains the matched value. `--json` and `--sarif` are mutually exclusive, `--limit` still caps the results, and the run's `properties` records the total hit count and whether it was truncated.

For CI, `--fail-on-secrets` exits `1` when a secret-like string is in a kept file, **even after redaction**: redaction is a seatbelt, so a pipeline should stop and let a human rotate the credential or ignore the file rather than ship a context artifact that contains one. It also works with `--dry-run`, and the GitHub Action exposes it as `fail-on-secrets`. `--no-fail-on-secrets` overrides a config that enables it.

## Markdown fences

If a packed file itself contains `` ``` ``, ctxpack lengthens the fence (```` ````, then longer) so the pack stays valid markdown. XML and JSON formats do not have this problem.

File names are display text too: a path may legally contain a newline, tab, or another control character, so the tree and the markdown headings show them escaped (`\n`, `\t`, `\u001b`) instead of letting one entry become several lines.

## Output formats

**markdown** — headings + fenced code. Best for ChatGPT / Copilot paste.

**xml** — `<context><file path="…">`. Best for Claude. `& < > " '` are escaped.

**json** — `{ generator, author, root, tree, files: [{ path, tokens, size, truncated, content }] }`.

Every format includes attribution: KodYazicam / ctxpack.

## Library API

After `npm install @kodyazicam/ctxpack`:

```ts
import { pack, estimateTokens, findSecrets, redactSecrets, walkFiles } from "@kodyazicam/ctxpack";

const result = pack({
  root: process.cwd(),
  maxTokens: 16_000,
  format: "markdown",   // "xml" | "json"
  redact: true,
  tree: true,
  extraIgnore: ["vendor/**"],
  include: ["src/**", "README.md"],
});

result.output;         // string
result.files;          // kept files
result.dropped;        // over budget
result.tokens;         // estimate of output
result.redactedCount;
```

| Export | Purpose |
| --- | --- |
| `pack(options)` | Walk, rank, budget, render |
| `splitPack(files, options)` | Split a packed file list into numbered parts within a budget |
| `estimateTokens(text)` | Fast cl100k-ish estimate |
| `findSecrets(text)` / `redactSecrets(text)` | Secret scan |
| `walkFiles(options)` | Gitignore-aware walker |
| `buildTree(paths)` | Render the repository tree of a path list |
| `changedFiles(options)` | Paths changed since a git ref (for `onlyPaths`) |
| `readPathLists(paths)` / `parsePathList(text)` | Read exact-path lists (the `--files-from` format) |
| `combinePathFilters(gitPaths, listedPaths)` | Intersect two exact-path filters |
| `readSnapshot(path)` | Directory or JSON pack → snapshot |
| `readSnapshotPair(before, after)` | Both sides of a diff, skipping the other side's pack inside a directory |
| `diffSnapshots(before, after)` | Classify added, removed, changed, and unchanged files |
| `formatDiff(diff)` | Human-readable diff report |
| `collectStats(options)` / `formatStats(stats)` | Per-extension, largest-file, token, and secret summary |
| `runCli(argv)` | Same as the binary |
| `packageVersion()` | Version from package.json |
| `createMcpServer()` | Build the MCP server without starting a transport (`@kodyazicam/ctxpack/mcp`) |

## Examples

```bash
# monorepo: keep two apps + shared packages, drop tests and generated code
ctxpack . \
  --include "apps/web/**" \
  --include "apps/api/**" \
  --include "packages/ui/**" \
  --include "packages/config/**" \
  --ignore "**/*.test.ts" \
  --ignore "**/generated/**" \
  -o monorepo.md

# ignore generated clients
ctxpack . --ignore generated/** --ignore "*.gen.ts" -o prompt.md

# packing-only rules kept out of .gitignore
ctxpack . --ignore-file .ctxignore -o prompt.md

# CI artifact
ctxpack . --max-tokens 24000 -o "$RUNNER_TEMP/context.md"

# inspect ranking
ctxpack . --dry-run --verbose 2> plan.txt
```

A checked-in, reproducible fixture lives in [`examples/demo`](examples/demo/README.md): a tiny TypeScript project with a nested `.gitignore` and an ignored build artifact. Its README lists the exact commands and explains why each file is kept or dropped, and a test packs it so the example cannot rot.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Output is huge | `--max-tokens 8000` and/or `--include src/**` |
| Missing files | They may be gitignored (including nested), a secret file, binary, filtered by `--include` / `--files-from`, or dropped by budget. `--verbose` names the reason for each skipped path; `git check-ignore -v <path>` names the exact ignore rule |
| Secrets still visible | Pattern may not match. `--ignore` that file. Never `--no-redact` in CI logs |
| `Unknown option` | Flags are GNU-style. Put the directory first: `ctxpack ./src -o out.md` |
| `requires a value` | The flag was followed by another flag. Pass its value, use `--flag=value`, or put `--` before a path that starts with `-` |
| Estimate feels low/high | It is approximate. Tighten `--max-tokens` |
| Markdown looks broken | File contained fences; ctxpack lengthens them. Re-run on latest |

## FAQ

**Does it upload my code?** No. Local filesystem only.

**Can I pack a single file?** `--include path/to/file.ts`.

**Windows paths?** Globs use `/`. The walker normalizes separators.

**Should I commit `prompt.md`?** No. It can contain source and (if you disabled redaction) secrets. Add it to `.gitignore`.

**Is it on npm?** Yes: `npx @kodyazicam/ctxpack` or `npm install -g @kodyazicam/ctxpack`. The scoped name avoids colliding with the unrelated public `ctxpack` package.

## License

MIT-0 (MIT No Attribution). See [LICENSE](./LICENSE).

Use, modify, and distribute freely, including commercially, with no attribution requirement.

<p align="center"><sub>Built by <a href="https://github.com/KodYazicam">KodYazicam</a></sub></p>
