# Benchmark

How much context does each tool produce for the same checkout, and how long
does it take? This is a size-and-time comparison, not a quality score: every
tool here includes roughly every tracked text file.

Run it yourself after `npm run build`:

```bash
node bench/run.mjs [target-dir]
```

The runner uses `ctxpack` from this checkout and whichever of `repomix`,
`gitingest`, or `code2prompt` is on `PATH` (repomix falls back to
`npx repomix@1.19.0`, which adds its startup to the measured time). A missing
tool is reported as skipped, never faked. One warm-up run is discarded, then
the median of three timed runs is reported. Outputs go to a temporary
directory, outside the target, and the token count is measured on the final
document with `cl100k_base` when `tiktoken` is installed (the heuristic
estimator otherwise).

## Snapshot

- Target: this repository at `dfccd05` (main before this directory existed), 55 files.
- Host: Linux `aarch64`, Node `v22.23.2`, Python `3.12.3`, 2026-12-16.
- Commands (each tool's defaults, markdown text output):
  - `ctxpack`: `node dist/cli.js <target> --format markdown --max-tokens 10000000 -o out.md`
  - `repomix` 1.19.0: `repomix <target> --style markdown --output out.md --quiet`
  - `gitingest`: `python3 -m gitingest <target> -o out.txt`
  - `code2prompt` 4.2.0: `code2prompt <target>`

| Tool | Version | Output bytes | Tokens (cl100k) | Median time |
| --- | --- | ---: | ---: | ---: |
| ctxpack | 1.2.1 | 353,811 | 92,832 | 0.82s |
| repomix | 1.19.0 | 347,256 | 90,780 | 1.03s |
| gitingest | python3 -m gitingest | 397,037 | 102,404 | 1.24s |
| code2prompt | 4.2.0 | — | — | skipped: no Linux arm64 release |

## Caveats

- The formats differ: repomix and ctxpack write markdown, gitingest a text
  digest. Headers, trees, and fences are part of each token count.
- Each tool applies its own default ignore rules and its own file-selection
  heuristics, so the documents do not contain exactly the same files.
- ctxpack redacts secret-like strings by default (this repository contains
  intentional test fixtures); repomix and gitingest do not. Redaction slightly
  shortens the output.
- Timings include process startup and are specific to this machine. Treat them
  as a snapshot, not a leaderboard.
- `cl100k_base` is OpenAI's tokenizer. Claude and Gemini count differently;
  the relative sizes are the useful part.
- `code2prompt` 4.2.0 publishes `aarch64-apple-darwin`, `x86_64-apple-darwin`,
  `x86_64-pc-windows-msvc`, and `x86_64-unknown-linux-gnu` builds, so it cannot
  run on an arm64 Linux host. The entry runs automatically where it is
  installed.
