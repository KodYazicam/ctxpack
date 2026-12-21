import { escapeControlChars } from "./escape.js";

export interface SecretHit {
  line: number;
  kind: string;
  snippet: string;
}

const REDACTED = "[REDACTED]";

/**
 * A pattern either redacts its whole match (the default) or decides what to
 * keep. The second form is needed for a URL, where only the password is a
 * secret, and for `KEY=value` assignments, where the key is useful context.
 * Returning null means "this looks like a placeholder": no hit, no count.
 */
interface SecretPattern {
  kind: string;
  regex: RegExp;
  replace?: (match: string, groups: string[]) => string | null;
}

/**
 * A PEM private key is only a secret as a whole block: redacting the
 * `BEGIN` header alone leaves the key material in the output. The
 * backreference keeps BEGIN and END paired; without an END (a truncated
 * file) the block is redacted to the end of the text, which is safe.
 */
const PEM_PRIVATE_KEY =
  /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g;

/**
 * A key is secret-named when one of these words is a whole part of it:
 * `DB_PASSWORD`, `api-key`, `client_secret`, `GITHUB_TOKEN`. The lookarounds
 * reject a word glued to more letters (`tokenizer`, `authorization`) while
 * still accepting `_`/`-`/`.` separators.
 */
const SENSITIVE_KEY_WORD = "api[_-]?key|secret|password|passwd|token|auth";
/**
 * The run after the sensitive word is bounded. When no separator follows, the
 * engine retries the trailing class from every occurrence of the word, which
 * is quadratic on a line like `password.password…` (180 KB took 27 seconds).
 * A real key name is far shorter than this cap, and the leading run stays
 * unbounded so a key after a long dotted run is still found.
 */
const SENSITIVE_KEY_SUFFIX_MAX = 128;
const SENSITIVE_KEY_BODY = `[A-Za-z0-9_.-]*(?<![A-Za-z])(?:${SENSITIVE_KEY_WORD})(?![A-Za-z])[A-Za-z0-9_.-]{0,${SENSITIVE_KEY_SUFFIX_MAX}}`;

/**
 * An assignment separator. `=` and `:` (a YAML mapping, a shell operator) are
 * the plain forms; Make and Go also write a compound operator (`API_KEY :=`,
 * `TOKEN ?=`, `VAR ::=`), and a single-character class read that as no
 * assignment at all, so the value stayed in the output. Only the operator is
 * widened: the value rules, placeholder exclusions, and terminators are the
 * same for every form.
 */
const ASSIGNMENT = "(?:(?:::)?[:?]?=|[=:])";

/**
 * camelCase keys (`dbPassword`, `accessToken`) need their own case-sensitive
 * pattern: under the `i` flag `[A-Z]` also matches a lowercase letter, so the
 * boundary that rejects `tokenizer` cannot express "lowercase, then uppercase".
 * The suffix must end the key, so `passwordHash` and `tokenCount` stay alone.
 */
const CAMEL_KEY_SUFFIX = "Password|Passwd|Secret|Token|ApiKey";
const CAMEL_KEY_BODY = `[A-Za-z0-9_.-]*?(?:${CAMEL_KEY_SUFFIX})(?![A-Za-z])`;

/**
 * A camelCase key that ends in a sensitive suffix but names a count or a
 * cursor, not a credential: `maxToken`, `nextPageToken`, `pageToken`.
 */
const NON_SECRET_CAMEL_PREFIX =
  /(?:max|min|next|prev|previous|page|cursor|continuation|last|first|skip|offset|limit)$/i;

/**
 * The inside of a quoted value, ending at the matching quote (group 4 of the
 * surrounding expression). Excluding both quote characters, as the first
 * version did, missed a value that contains the other quote (`"it's…"`) and
 * stopped at an escaped closing quote (`"abc\"def…"`), redacting only the head
 * of the value while the tail stayed in the output. An escape is consumed as a
 * pair, so the closing quote is the first unescaped one, and the match never
 * crosses a line.
 */
const QUOTED_VALUE = String.raw`((?:[^\\\n]|\\.){8,}?)`;

function isNonSecretCamelKey(key: string): boolean {
  const suffix = /(?:Password|Passwd|Secret|Token|ApiKey)$/.exec(key)?.[0];
  return suffix !== undefined && NON_SECRET_CAMEL_PREFIX.test(key.slice(0, -suffix.length));
}

/** Values that name a secret instead of holding one. */
export function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim().replace(/^["'`]/, "").replace(/["'`]$/, "");
  if (trimmed === "") return true;
  if (/^(?:changeme|change[_-]?me|placeholder|example|dummy|redacted)$/i.test(trimmed)) {
    return true;
  }
  if (/^your[_-]/i.test(trimmed)) return true;
  if (/^<.*>$/.test(trimmed)) return true;
  if (/^\$\{.*\}$/.test(trimmed)) return true;
  if (/^process\.env\./i.test(trimmed)) return true;
  if (/^x{4,}$/i.test(trimmed)) return true;
  if (/^\[REDACTED\]$/.test(trimmed)) return true;
  return false;
}

const PATTERNS: SecretPattern[] = [
  { kind: "private-key", regex: PEM_PRIVATE_KEY },
  // An AWS access key ID is a 4-character type prefix plus 16 uppercase
  // alphanumerics. AKIA is a long-lived IAM key, but STS temporary credentials
  // use other prefixes (ASIA is the common one), and a temporary key in a CI
  // log or shell history is just as sensitive. The prefix set follows the
  // gitleaks rule.
  { kind: "aws-access-key", regex: /\b(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "aws-secret-key", regex: new RegExp(`\\b(?:aws)?[_-]?secret[_-]?access[_-]?key\\b\\s*${ASSIGNMENT}\\s*['"][A-Za-z0-9/+=]{40}['"]`, "gi") },
  { kind: "github-token", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
  { kind: "github-fine-grained", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: "gitlab-token", regex: /\bgl(?:pat|ptt|rt|oas|dt|soat|cbt|ft|imt)-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "vault-token", regex: /\bhv[sbr]\.[A-Za-z0-9]{24,}\b/g },
  { kind: "openai-key", regex: /\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "openai-key", regex: /\bsk-[A-Za-z0-9]{32,}\b/g },
  { kind: "anthropic-key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  // The OpenAI pattern stops at the first hyphen after `sk-`, so a prefixed
  // OpenAI-compatible key (OpenRouter) needs its own pattern.
  { kind: "openrouter-key", regex: /\bsk-or-v1-[A-Za-z0-9]{32,}\b/g },
  { kind: "perplexity-key", regex: /\bpplx-[A-Za-z0-9]{32,}\b/g },
  { kind: "huggingface-token", regex: /\bhf_[A-Za-z0-9]{30,}\b/g },
  // pk_live_ is Stripe's publishable key: it is meant for client-side code and
  // grants no account access, so it is not a secret. sk_ (secret) and rk_
  // (restricted) are.
  { kind: "stripe-key", regex: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g },
  { kind: "stripe-webhook", regex: /\bwhsec_[A-Za-z0-9]{16,}\b/g },
  { kind: "sendgrid-key", regex: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { kind: "slack-token", regex: /\bx(?:ox[baprs]|app)-[A-Za-z0-9-]{10,}\b/g },
  // Session tokens (xoxc) and the cookie that accompanies them (xoxd) are
  // cookies, not bot tokens: the d token is URL-encoded, so the class is wider.
  { kind: "slack-token", regex: /\bxox[cd]-[A-Za-z0-9%._-]{20,}\b/g },
  { kind: "slack-webhook", regex: /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,}\b/g },
  { kind: "discord-webhook", regex: /\bhttps:\/\/(?:[\w-]+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{30,}/g },
  { kind: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "google-oauth-secret", regex: /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "digitalocean-token", regex: /\b(?:dop|doo)_v1_[a-f0-9]{64}\b/g },
  { kind: "supabase-token", regex: /\bsbp_[a-f0-9]{40}\b/g },
  { kind: "linear-token", regex: /\blin_api_[A-Za-z0-9]{40}\b/g },
  { kind: "groq-key", regex: /\bgsk_[A-Za-z0-9]{40,}\b/g },
  { kind: "replicate-token", regex: /\br8_[A-Za-z0-9]{30,}\b/g },
  { kind: "databricks-token", regex: /\bdapi[a-f0-9]{32}\b/g },
  { kind: "doppler-token", regex: /\bdp\.pt\.[A-Za-z0-9]{40,}\b/g },
  { kind: "age-secret-key", regex: /\bAGE-SECRET-KEY-1[0-9A-Z]{50,}\b/gi },
  // A Tailscale key is `tskey-<type>-<identifier>-<secret>`, two body segments
  // (the docs example is `tskey-api-abcDEF1CNTRL-091234567890ABCDEF`). One
  // segment missed every real key, because the identifier is followed by a
  // dash, and with a 20+ character identifier it redacted only the head and
  // left the secret segment in the output. The second segment is optional so
  // a legacy single-segment key stays covered; the lengths follow the shape
  // secretlint and TruffleHog match.
  {
    kind: "tailscale-key",
    regex: /\btskey-[a-z]{2,20}-[0-9A-Za-z_]{8,40}(?:-[0-9A-Za-z_]{16,60})?\b/g,
  },
  { kind: "telegram-bot-token", regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g },
  { kind: "npm-token", regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "discord-bot-token", regex: /\b[MN][A-Za-z\d]{23}\.[\w-]{6}\.[\w-]{27}\b/g },
  { kind: "pypi-token", regex: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}\b/g },
  { kind: "postman-key", regex: /\bPMAK-[A-Fa-f0-9]{24}-[A-Fa-f0-9]{34}\b/g },
  { kind: "shopify-token", regex: /\bshp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}\b/g },
  { kind: "twilio-api-key", regex: /\bSK[0-9a-f]{32}\b/g },
  { kind: "azure-storage-key", regex: /\bAccountKey\s*=\s*[A-Za-z0-9+/]{86}==/g },
  { kind: "azure-sas-key", regex: /\bSharedAccessKey\s*=\s*[A-Za-z0-9+/]{30,}={0,2}/g },
  { kind: "jwt", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  {
    kind: "url-password",
    // The scheme is capped at 64 bytes: an unbounded `[a-z0-9+.-]*` is
    // retried at every word boundary of a long dotted run (a.a.a…), which is
    // quadratic even when no URL is present. No real scheme comes close.
    regex: /\b([a-z][a-z0-9+.-]{0,63}:\/\/[^\s/:@]*):([^\s/@]+)@/gi,
    replace: (match, [prefix, password]) =>
      isPlaceholderSecret(password) ? null : `${prefix}:${REDACTED}@`,
  },
  {
    kind: "authorization",
    regex: /\b(Authorization\s*[:=]\s*)(["']?)(Basic|Bearer)(\s+)([^\s"']{8,})\2/gi,
    replace: (match, [prefix, quote, scheme, space, value]) =>
      isPlaceholderSecret(value)
        ? null
        : `${prefix}${quote}${scheme}${space}${REDACTED}${quote}`,
  },
  {
    kind: "generic-secret",
    // The leading boundary keeps the scan linear: without it the greedy key
    // body is retried at every offset of a long alphanumeric run, which is
    // quadratic (a 200 KB minified line took minutes). A match can only start
    // at the beginning of a run, where it can still reach any key inside it.
    regex: new RegExp(
      `(["']?)(?<![A-Za-z0-9_.-])(${SENSITIVE_KEY_BODY})\\1(\\s*${ASSIGNMENT}\\s*)(["'])${QUOTED_VALUE}\\4`,
      "gi",
    ),
    replace: (match, [keyQuote, key, separator, valueQuote, value]) =>
      isPlaceholderSecret(value)
        ? null
        : `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED}${valueQuote}`,
  },
  {
    kind: "env-secret",
    // Same boundary as generic-secret, plus `.`/`-`: a dotted or dashed run
    // must be entered once at its start, not at every separator.
    // The value must end at a terminator, not only at the end of the line:
    // a shell/Docker/CI line puts a command, an operator, or a comment after
    // the assignment (`API_KEY=… docker run`), and the quoted form is
    // redacted there too. A value followed by `(` is an expression
    // (`password=getPassword()`), so it is still left alone.
    regex: new RegExp(
      `(?<![A-Za-z0-9_.-])(${SENSITIVE_KEY_BODY})(\\s*${ASSIGNMENT}\\s*)(?!["'\`])([^\\s\`(){}\\[\\]#;,]{8,})(?=[ \\t]*(?:(?:[#;]|//).*)?\\r?$|[ \\t"'\`;,\\]})]|[|&<>])`,
      "gim",
    ),
    replace: (match, [key, separator, value]) =>
      isPlaceholderSecret(value) ? null : `${key}${separator}${REDACTED}`,
  },
  {
    kind: "generic-secret",
    // Same shape as generic-secret, for camelCase keys. Case-sensitive on
    // purpose: the suffix is a capital letter inside the key.
    regex: new RegExp(
      `(["']?)(?<![A-Za-z0-9_.-])(${CAMEL_KEY_BODY})\\1(\\s*${ASSIGNMENT}\\s*)(["'])${QUOTED_VALUE}\\4`,
      "g",
    ),
    replace: (match, [keyQuote, key, separator, valueQuote, value]) =>
      isNonSecretCamelKey(key) || isPlaceholderSecret(value)
        ? null
        : `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED}${valueQuote}`,
  },
  {
    kind: "env-secret",
    // The unquoted counterpart, for `dbPassword: value` in YAML or shell.
    regex: new RegExp(
      `(?<![A-Za-z0-9_.-])(${CAMEL_KEY_BODY})(\\s*${ASSIGNMENT}\\s*)(?!["'\`])([^\\s\`(){}\\[\\]#;,]{8,})(?=[ \\t]*(?:(?:[#;]|//).*)?\\r?$|[ \\t"'\`;,\\]})]|[|&<>])`,
      "gm",
    ),
    replace: (match, [key, separator, value]) =>
      isNonSecretCamelKey(key) || isPlaceholderSecret(value)
        ? null
        : `${key}${separator}${REDACTED}`,
  },
];

export function findSecrets(content: string): SecretHit[] {
  // Scan the whole text, not one line at a time: redaction already works on
  // the whole text, so a pattern may match across a newline (a PEM block, or
  // `password =` followed by its quoted value on the next line). Line-based
  // scanning silently missed those and disagreed with redactSecrets.
  const lineStarts = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "\n") lineStarts.push(i + 1);
  }
  const hits: Array<SecretHit & { order: number }> = [];
  const seen = new Set<string>();
  PATTERNS.forEach((pattern, order) => {
    const { regex } = pattern;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      if (replacementFor(pattern, match[0], match.slice(1).map(String)) === null) continue;
      const line = lineNumber(lineStarts, match.index);
      // One hit per pattern per line, like the old line-by-line scan.
      const key = `${line}:${order}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push({
          line,
          kind: pattern.kind,
          snippet: snippetForMatch(content, match.index, match[0].length),
          order,
        });
      }
    }
  });
  hits.sort((a, b) => a.line - b.line || a.order - b.order);
  return hits.map(({ line, kind, snippet }) => ({ line, kind, snippet }));
}

/** 1-based line number of an offset, via binary search over line starts. */
function lineNumber(lineStarts: number[], index: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineStarts[mid] <= index) low = mid + 1;
    else high = mid - 1;
  }
  return high + 1;
}

function replacementFor(pattern: SecretPattern, match: string, groups: string[]): string | null {
  if (!pattern.replace) return REDACTED;
  return pattern.replace(match, groups);
}

export function redactSecrets(content: string): { text: string; count: number } {
  let count = 0;
  let text = content;
  for (const pattern of PATTERNS) {
    pattern.regex.lastIndex = 0;
    text = text.replace(pattern.regex, (...args: unknown[]) => {
      const match = String(args[0]);
      // The last two arguments are the offset and the whole input.
      const groups = args.slice(1, args.length - 2).map(String);
      const replacement = replacementFor(pattern, match, groups);
      if (replacement === null) return match;
      count += 1;
      return replacement;
    });
  }
  return { text, count };
}

/**
 * Snippet for a match, masked before shortening: the match itself may cross
 * lines, so only its first line is shown and the matched span on that line is
 * replaced even when the pattern needs the following lines to match.
 */
function snippetForMatch(content: string, index: number, length: number): string {
  const lineStart = content.lastIndexOf("\n", index - 1) + 1;
  let lineEnd = content.indexOf("\n", index);
  if (lineEnd === -1) lineEnd = content.length;
  const line = content.slice(lineStart, lineEnd).replace(/\r$/, "");
  const from = Math.max(0, Math.min(index - lineStart, line.length));
  const to = Math.max(from, Math.min(index - lineStart + length, line.length));
  return snippetFor(line.slice(0, from) + REDACTED + line.slice(to));
}

/**
 * Redact before shortening: a long line must never echo the value that the
 * pattern matched, even when the secret sits past the truncation point.
 */
function snippetFor(line: string): string {
  let redacted = line;
  for (const { regex } of PATTERNS) {
    regex.lastIndex = 0;
    redacted = redacted.replace(regex, REDACTED);
  }
  // Escape after shortening: an escape sequence is longer than the character
  // it replaces, and cutting one in half would be worse than a longer line.
  return escapeControlChars(redacted.length <= 80 ? redacted : `${redacted.slice(0, 77)}...`);
}
