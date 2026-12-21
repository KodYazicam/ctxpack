# Security Policy

## Supported versions

Supported line: the latest `1.x` release on npm (`@kodyazicam/ctxpack`) and `main` on GitHub. Older versions receive fixes only when the issue is exploitable and the upgrade is trivial.

## What ctxpack does with your files

ctxpack reads a directory on the local machine and writes a prompt file. It never opens a network socket. There is no telemetry.

It **will** put source into the output file. Treat `prompt.md` as sensitive:

- Do not commit it.
- Do not paste it into a public gist if the repo is private.
- `--no-redact` leaves secret-like strings intact. Do not use it in CI logs.

## Secret redaction

Redaction is regex-based. It is a seatbelt, not a vault. It matches:

- AWS access keys (`AKIA…` / `ASIA…`) and secret access key assignments
- GitHub tokens (`ghp_`, `gho_`, `github_pat_`)
- GitLab tokens (`glpat-`, `glptt-`, `glrt-`, `gloas-`, and the other `gl*` prefixes)
- OpenAI keys (`sk-…`, `sk-proj-…`, `sk-svcacct-…`)
- Anthropic (`sk-ant-…`)
- Hugging Face tokens (`hf_…`), OpenRouter (`sk-or-v1-…`), and Perplexity (`pplx-…`) keys
- Stripe live / webhook secrets
- SendGrid keys (`SG.…`)
- Slack tokens and webhook URLs
- Google API keys (`AIza…`) and OAuth client secrets (`GOCSPX-…`)
- DigitalOcean, Supabase, Linear, Groq, Replicate, Databricks, and Doppler tokens, HashiCorp Vault tokens (`hvs.`/`hvb.`/`hvr.`), Tailscale keys (`tskey-…`), and age secret keys (`AGE-SECRET-KEY-…`)
- JWTs (`eyJ…`)
- Telegram bot tokens
- npm access tokens (`npm_…`)
- Discord bot tokens and webhook URLs, PyPI tokens (`pypi-…`), Postman API keys (`PMAK-…`), Shopify access tokens (`shpat_…`), Twilio API keys (`SK` + hex), and Azure `AccountKey=` / `SharedAccessKey=` values
- PEM private keys
- Generic secret-named assignments, quoted or unquoted (`password=`,
  `DB_PASSWORD=`, `password: …` in YAML, `"api_key": "…"`, `token: "…"`), with
  values of at least 8 characters
- URL credentials (`postgres://user:<password>@host`): only the password is
  redacted
- `Authorization: Basic …` and `Authorization: Bearer …` headers

Placeholders are skipped: `changeme`, `your_*`, `<...>`, `${...}`,
`process.env.*`, and `xxxx`.

Separately, files with secret-bearing names are never packed by filename:
`.env`, `.env.*` (except `.example`, `.sample`, `.template`), `.envrc`,
`*.pem`, `*.key`, `*.p12`, `*.p8`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`,
`id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*` (a `.pub` is a public key and
is kept), `.npmrc`, `.netrc`, `.pypirc`, `.pgpass`, `.htpasswd`,
`.git-credentials`, and `credentials.json`. A file symlink is judged by its
target name too. This
denylist applies regardless of `defaultIgnores`, `--include`, `--ignore`,
or the surface (CLI, MCP, GitHub Action). Only the CLI exposes
`--allow-secret-files`, and it warns on stderr.

The README's [secret redaction](README.md#secret-redaction) section is the canonical list.

It will miss custom formats, and a secret split across strings or built at
runtime can evade a regex. The filename denylist only covers common names.
If a file must never leave the machine, `--ignore` it.

## Reporting a vulnerability

Email is not required. Open a **private** GitHub security advisory on [KodYazicam/ctxpack](https://github.com/KodYazicam/ctxpack/security/advisories/new), or an issue without a proof-of-concept payload if that is all you have.

Please include:

- ctxpack version (`node dist/cli.js --version`)
- Node version
- Whether the issue is in the walker, redaction, or the CLI write path
