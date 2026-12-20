import { extname } from "node:path";
import type { IgnorePattern } from "./gitignore.js";
import { quotedComponentBytes } from "./rawpath.js";
import { assertRoot } from "./pack.js";
import { filterSecretFiles } from "./secret-files.js";
import { findSecrets } from "./secrets.js";
import { estimateTokens } from "./tokens.js";
import { walkFiles, displayPath } from "./walk.js";

export interface StatsOptions {
  root: string;
  /** How many entries the largest-file list holds. Defaults to 10. */
  top?: number;
  include?: string[];
  ignore?: IgnorePattern[];
  maxFileBytes?: number;
  /** Apply the built-in noise ignores. Defaults to true. Secret files are always skipped. */
  defaultIgnores?: boolean;
  /** CLI-only escape hatch for the secret-file denylist. */
  allowSecretFiles?: boolean;
  /**
   * Exact relative paths to keep, e.g. the files changed since a git ref.
   * Composes with include / ignore exactly like `pack()`.
   */
  onlyPaths?: string[];
}

export interface ExtensionStats {
  /** Lowercase extension with its dot, or "(none)" for extensionless files. */
  extension: string;
  files: number;
  bytes: number;
  tokens: number;
}

export interface FileStats {
  path: string;
  bytes: number;
  tokens: number;
}

export interface RepoStats {
  root: string;
  files: number;
  /** On-disk size of the packed files. */
  bytes: number;
  /** Estimated tokens of the packed content (after any truncation). */
  tokens: number;
  secrets: number;
  byExtension: ExtensionStats[];
  largest: FileStats[];
}

/**
 * Aggregate what a pack of `root` would contain. Reuses [walkFiles], so every
 * ignore rule, binary skip, and truncation behaves exactly like `pack`.
 */
export function collectStats(options: StatsOptions): RepoStats {
  assertRoot(options.root);
  const top = options.top ?? 10;
  if (!Number.isInteger(top) || top < 0) {
    throw new Error("top must be a non-negative integer");
  }
  const files = filterSecretFiles(
    walkFiles({
      root: options.root,
      include: options.include,
      extraIgnore: options.ignore,
      maxFileBytes: options.maxFileBytes,
      defaultIgnores: options.defaultIgnores,
      allowSecretFiles: options.allowSecretFiles,
      onlyPaths: options.onlyPaths,
    }),
    options.allowSecretFiles,
  );

  let bytes = 0;
  let tokens = 0;
  let secrets = 0;
  const extensions = new Map<string, ExtensionStats>();
  const largest: FileStats[] = [];
  for (const file of files) {
    const fileTokens = estimateTokens(file.content);
    bytes += file.size;
    tokens += fileTokens;
    secrets += findSecrets(file.content).length;
    const extension = extensionOf(file.path);
    const bucket = extensions.get(extension) ?? { extension, files: 0, bytes: 0, tokens: 0 };
    bucket.files += 1;
    bucket.bytes += file.size;
    bucket.tokens += fileTokens;
    extensions.set(extension, bucket);
    largest.push({ path: file.path, bytes: file.size, tokens: fileTokens });
  }

  const byExtension = [...extensions.values()].sort(
    (a, b) =>
      b.tokens - a.tokens ||
      b.bytes - a.bytes ||
      (a.extension < b.extension ? -1 : a.extension > b.extension ? 1 : 0),
  );
  largest.sort(
    (a, b) => b.tokens - a.tokens || b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );

  return {
    root: options.root,
    files: files.length,
    bytes,
    tokens,
    secrets,
    byExtension,
    largest: largest.slice(0, top),
  };
}

/**
 * Lowercase extension of a packed path. A component that is not valid UTF-8 is
 * shown quoted; its decoded bytes still end in the real extension, so judge
 * that instead of the trailing quote.
 */
function extensionOf(path: string): string {
  const shown = path.slice(path.lastIndexOf("/") + 1);
  const raw = quotedComponentBytes(shown);
  const extension = extname(raw === undefined ? path : raw.toString("utf8")).toLowerCase();
  return extension || "(none)";
}

/** Largest number, without spreading a list that may be longer than the argument limit. */
function maxOf(values: number[]): number {
  let max = -Infinity;
  for (const value of values) if (value > max) max = value;
  return max;
}

/** Human-readable report, mirroring the `ctxpack stats` output. */
export function formatStats(stats: RepoStats): string {
  // Paths and extensions come from the filesystem (or a JSON pack), so a
  // control character is shown escaped: one entry stays one line.
  const byExtension = stats.byExtension.map((entry) => ({
    ...entry,
    extension: displayPath(entry.extension),
  }));
  const largest = stats.largest.map((entry) => ({ ...entry, path: displayPath(entry.path) }));
  const lines = [
    `root      ${displayPath(stats.root)}`,
    `files     ${stats.files}`,
    `bytes     ${stats.bytes}`,
    `tokens≈   ${stats.tokens}`,
    `secrets   ${stats.secrets}`,
    "",
    "by extension:",
  ];
  if (byExtension.length === 0) {
    lines.push("  (no files)");
  } else {
    const extWidth = maxOf(byExtension.map((entry) => entry.extension.length));
    const filesWidth = maxOf(byExtension.map((entry) => String(entry.files).length));
    const bytesWidth = maxOf(byExtension.map((entry) => String(entry.bytes).length));
    for (const entry of byExtension) {
      lines.push(
        `  ${entry.extension.padEnd(extWidth)}  ${String(entry.files).padStart(filesWidth)} files  ${String(entry.bytes).padStart(bytesWidth)} bytes  tokens≈${entry.tokens}`,
      );
    }
  }
  lines.push("", "largest files:");
  if (largest.length === 0) {
    lines.push("  (no files)");
  } else {
    const tokensWidth = maxOf(largest.map((entry) => String(entry.tokens).length));
    const bytesWidth = maxOf(largest.map((entry) => String(entry.bytes).length));
    for (const entry of largest) {
      lines.push(
        `  tokens≈${String(entry.tokens).padStart(tokensWidth)}  ${String(entry.bytes).padStart(bytesWidth)} bytes  ${entry.path}`,
      );
    }
  }
  return lines.join("\n") + "\n";
}
