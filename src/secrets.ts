export interface SecretHit {
  line: number;
  kind: string;
  snippet: string;
}

const REDACTED = "[REDACTED]";

/**
 * A PEM private key is only a secret as a whole block: redacting the
 * `BEGIN` header alone leaves the key material in the output. The
 * backreference keeps BEGIN and END paired; without an END (a truncated
 * file) the block is redacted to the end of the text, which is safe.
 */
const PEM_PRIVATE_KEY =
  /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g;

const PATTERNS: Array<{ kind: string; regex: RegExp }> = [
  { kind: "private-key", regex: PEM_PRIVATE_KEY },
  { kind: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: "aws-secret-key", regex: /\b(?:aws)?[_-]?secret[_-]?access[_-]?key\b\s*[:=]\s*['"][A-Za-z0-9/+=]{40}['"]/gi },
  { kind: "github-token", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
  { kind: "github-fine-grained", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: "gitlab-token", regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "openai-key", regex: /\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "openai-key", regex: /\bsk-[A-Za-z0-9]{32,}\b/g },
  { kind: "anthropic-key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "huggingface-token", regex: /\bhf_[A-Za-z0-9]{30,}\b/g },
  { kind: "stripe-key", regex: /\b(?:sk|rk|pk)_live_[A-Za-z0-9]{16,}\b/g },
  { kind: "stripe-webhook", regex: /\bwhsec_[A-Za-z0-9]{16,}\b/g },
  { kind: "sendgrid-key", regex: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { kind: "slack-token", regex: /\bx(?:ox[baprs]|app)-[A-Za-z0-9-]{10,}\b/g },
  { kind: "slack-webhook", regex: /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,}\b/g },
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
  { kind: "tailscale-key", regex: /\btskey-[a-z]+-[A-Za-z0-9]{20,}\b/g },
  { kind: "telegram-bot-token", regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g },
  { kind: "npm-token", regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "discord-bot-token", regex: /\b[MN][A-Za-z\d]{23}\.[\w-]{6}\.[\w-]{27}\b/g },
  { kind: "pypi-token", regex: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}\b/g },
  { kind: "postman-key", regex: /\bPMAK-[A-Fa-f0-9]{24}-[A-Fa-f0-9]{34}\b/g },
  { kind: "shopify-token", regex: /\bshp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}\b/g },
  { kind: "twilio-api-key", regex: /\bSK[0-9a-f]{32}\b/g },
  { kind: "azure-storage-key", regex: /\bAccountKey\s*=\s*[A-Za-z0-9+/]{86}==/g },
  { kind: "jwt", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  {
    kind: "generic-secret",
    regex:
      /\b(?:api[_-]?key|secret|password|token|passwd|auth)\b\s*[:=]\s*['"](?!\[REDACTED\])[^'"]{8,}['"]/gi,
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
  PATTERNS.forEach(({ kind, regex }, order) => {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      const line = lineNumber(lineStarts, match.index);
      // One hit per pattern per line, like the old line-by-line scan.
      const key = `${line}:${order}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push({
          line,
          kind,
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

export function redactSecrets(content: string): { text: string; count: number } {
  let count = 0;
  let text = content;
  for (const { regex } of PATTERNS) {
    regex.lastIndex = 0;
    text = text.replace(regex, () => {
      count += 1;
      return REDACTED;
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
  return redacted.length <= 80 ? redacted : `${redacted.slice(0, 77)}...`;
}
