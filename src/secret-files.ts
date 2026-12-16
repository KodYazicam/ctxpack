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
  const name = relPath.slice(relPath.lastIndexOf("/") + 1);
  const lower = name.toLowerCase();
  if (lower === ".env") return true;
  if (lower.startsWith(".env.")) return !TEMPLATE.test(lower);
  if (lower === ".npmrc" || lower === ".netrc" || lower === ".pypirc") return true;
  if (lower === "credentials.json") return true;
  if (/\.(?:pem|key|p12)$/.test(lower)) return true;
  if (lower.startsWith("id_rsa") || lower.startsWith("id_ed25519")) return true;
  return false;
}

/** Drop secret files unless the CLI explicitly asked for them. */
export function filterSecretFiles<T extends { path: string }>(
  files: T[],
  allowSecretFiles = false,
): T[] {
  return allowSecretFiles ? files : files.filter((file) => !isSecretFile(file.path));
}
