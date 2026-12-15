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
  { kind: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "slack-webhook", regex: /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,}\b/g },
  { kind: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "telegram-bot-token", regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g },
  { kind: "npm-token", regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "discord-bot-token", regex: /\b[MN][A-Za-z\d]{23}\.[\w-]{6}\.[\w-]{27}\b/g },
  { kind: "pypi-token", regex: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}\b/g },
  { kind: "postman-key", regex: /\bPMAK-[A-Fa-f0-9]{24}-[A-Fa-f0-9]{34}\b/g },
  { kind: "shopify-token", regex: /\bshp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}\b/g },
  { kind: "twilio-api-key", regex: /\bSK[0-9a-f]{32}\b/g },
  { kind: "azure-storage-key", regex: /\bAccountKey\s*=\s*[A-Za-z0-9+/]{86}==/g },
  {
    kind: "generic-secret",
    regex:
      /\b(?:api[_-]?key|secret|password|token|passwd|auth)\b\s*[:=]\s*['"](?!\[REDACTED\])[^'"]{8,}['"]/gi,
  },
];

export function findSecrets(content: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const { kind, regex } of PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(line)) {
        hits.push({
          line: i + 1,
          kind,
          snippet: snippetFor(line),
        });
      }
    }
  }
  return hits;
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
