# Demo project

A tiny TypeScript project that the docs and tests pack with `ctxpack`. It is
small enough to read in one sitting, but it contains every kind of file the
walker treats differently:

| Path | What it shows |
| --- | --- |
| `README.md`, `package.json` | High-priority files that survive the token budget |
| `src/index.ts`, `src/greet.ts`, `src/greet.test.ts` | Ordinary source files |
| `src/.gitignore` | A nested ignore file (`*.generated.ts` applies only under `src/`) |
| `src/types.generated.ts` | Dropped by the nested `.gitignore` |
| `.gitignore` | Root rules (`dist/`, `*.log`) |
| `dist/bundle.js` | A build artifact: dropped by `.gitignore` and the built-in defaults |
| `debug.log` | Dropped by `*.log` |

`dist/bundle.js`, `debug.log`, and `src/types.generated.ts` are committed on
purpose (with `git add -f`) so the demo has something to drop; a real project
would not track them. This is a fixture for packing, not a runnable app:
there is nothing to install.

## Try it

From the repository root:

```bash
# What would be packed, with one line per file and the reason it was kept.
npx ctxpack examples/demo --dry-run --verbose

# Write the pack, then compare the directory with the snapshot.
npx ctxpack examples/demo -o /tmp/demo.md
npx ctxpack examples/demo --format json -o /tmp/demo.json
npx ctxpack diff examples/demo /tmp/demo.json
```

## Why the ranking keeps what it keeps

`ctxpack` scores files by how useful they usually are to a model: a README
and a manifest first, then source, then tests. `dist/bundle.js` never reaches
that ranking because it is ignored twice (the demo `.gitignore` and the
built-in `dist/` default), and `src/types.generated.ts` is dropped by the
nested `src/.gitignore`. Running the same command twice produces the same
output: paths are ordered by code unit, not by the machine's locale.
