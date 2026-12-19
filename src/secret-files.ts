import { quotedComponentBytes } from "./rawpath.js";

/**
 * Secret files are never packed by filename, independent of ignore rules,
 * include globs, and the `defaultIgnores` switch. A `.env` is excluded even
 * when the walker is told to include it: a context pack is exactly the kind of
 * artifact that must not carry one.
 *
 * The list is deliberately narrow and name-based. It is a second seatbelt next
 * to content redaction, not a replacement: an unusual secret file name is
 * still covered by the redactor, and `--allow-secret-files` is the explicit
 * CLI escape hatch.
 */
const TEMPLATE = /^\.env\.(?:example|sample|template)$/i;

export function isSecretFile(relPath: string): boolean {
  const shown = relPath.slice(relPath.lastIndexOf("/") + 1);
  // A name that is not valid UTF-8 is shown quoted; judge the decoded bytes so
  // a suffix like ".pem" is still recognized.
  const name = quotedComponentBytes(shown)?.toString("utf8") ?? shown;
  const lower = name.toLowerCase();
  if (lower === ".env" || lower === ".envrc") return true;
  if (lower.startsWith(".env.")) return !TEMPLATE.test(lower);
  if (
    lower === ".npmrc" ||
    lower === ".netrc" ||
    lower === ".pypirc" ||
    lower === ".pgpass" ||
    lower === ".htpasswd" ||
    lower === ".git-credentials"
  ) {
    return true;
  }
  if (lower === "credentials.json") return true;
  if (/\.(?:pem|key|p12|p8|pfx|ppk|jks|keystore)$/.test(lower)) return true;
  // A public half (`id_rsa.pub`) is meant to be shared; the private file that
  // ssh-keygen writes next to it has no suffix.
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)/.test(lower)) return !lower.endsWith(".pub");
  return false;
}

/** Drop secret files unless the CLI explicitly asked for them. */
export function filterSecretFiles<T extends { path: string; realPath?: string }>(
  files: T[],
  allowSecretFiles = false,
  onSkip?: (file: T) => void,
): T[] {
  if (allowSecretFiles) return files;
  return files.filter((file) => {
    const secret =
      isSecretFile(file.path) || (file.realPath !== undefined && isSecretFile(file.realPath));
    if (secret) onSkip?.(file);
    return !secret;
  });
}
