import { resolve } from "node:path";
import type { IgnorePattern } from "./gitignore.js";
import { findSecrets, type SecretHit } from "./secrets.js";
import { filterSecretFiles } from "./secret-files.js";
import { assertRoot, pack, type OutputFormat, type PackResult } from "./pack.js";
import { changedFiles } from "./git.js";
import { diffSnapshots, formatDiff, readSnapshotPair, type SnapshotDiff } from "./diff.js";
import { collectStats, type RepoStats } from "./stats.js";
import { estimateTokens } from "./tokens.js";
import { walkFiles } from "./walk.js";
import { combinePathFilters } from "./pathlist.js";

export interface PackContextInput {
  root?: string;
  maxTokens?: number;
  format?: OutputFormat;
  redact?: boolean;
  tree?: boolean;
  include?: string[];
  ignore?: string[];
  maxFileBytes?: number;
  /** Apply the built-in noise ignores. Defaults to true. Secret files are always skipped. */
  defaultIgnores?: boolean;
  /** Only pack files changed since this git ref. */
  since?: string;
  /** Compare the index instead of the working tree. */
  staged?: boolean;
  /** Keep only these exact paths (relative to root); composes with since/staged. */
  files?: string[];
  /** Text prepended to the pack (an instruction or note for the model). */
  header?: string;
}

export interface PackContextOutput {
  root: string;
  format: OutputFormat;
  result: PackResult;
}

export interface PackContextStats {
  root: string;
  files: number;
  dropped: number;
  tokens: number;
  redacted: number;
  secrets: number;
  format: OutputFormat;
}

export interface ScanSecretsInput {
  text?: string;
  root?: string;
  include?: string[];
  ignore?: IgnorePattern[];
  maxFileBytes?: number;
  /** Apply the built-in noise ignores. Defaults to true. Secret files are always skipped. */
  defaultIgnores?: boolean;
  /** CLI-only escape hatch for the secret-file denylist; not exposed over MCP. */
  allowSecretFiles?: boolean;
  /** Only scan files changed since this git ref. */
  since?: string;
  /** Compare the index instead of the working tree. */
  staged?: boolean;
  /** Keep only these exact paths (relative to root); composes with since/staged. */
  files?: string[];
  limit?: number;
}

export interface ScannedSecret extends SecretHit {
  path: string;
}

export interface ScanSecretsOutput {
  root: string | null;
  scannedFiles: number;
  count: number;
  truncated: boolean;
  hits: ScannedSecret[];
}

const DEFAULT_MAX_TOKENS = 80_000;
const DEFAULT_MAX_SECRETS = 500;

export function packContext(input: PackContextInput = {}): PackContextOutput {
  const root = resolve(input.root ?? process.cwd());
  const format = input.format ?? "markdown";
  const onlyPaths = combinePathFilters(
    input.since !== undefined || input.staged
      ? changedFiles({ root, ref: input.since, staged: input.staged })
      : undefined,
    input.files?.filter(Boolean),
  );
  const result = pack({
    root,
    maxTokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
    format,
    redact: input.redact ?? true,
    tree: input.tree ?? true,
    extraIgnore: input.ignore?.filter(Boolean),
    include: input.include?.filter(Boolean),
    onlyPaths,
    maxFileBytes: input.maxFileBytes,
    defaultIgnores: input.defaultIgnores,
    header: input.header,
  });
  return { root, format, result };
}

export function packContextStats(output: PackContextOutput): PackContextStats {
  return {
    root: output.root,
    files: output.result.files.length,
    dropped: output.result.dropped.length,
    tokens: output.result.tokens,
    redacted: output.result.redactedCount,
    secrets: output.result.secrets.length,
    format: output.format,
  };
}

export function scanSecrets(input: ScanSecretsInput = {}): ScanSecretsOutput {
  if (input.text !== undefined && input.root !== undefined) {
    throw new Error("scan_secrets accepts either text or root, not both");
  }
  const limit = Math.max(1, Math.min(input.limit ?? DEFAULT_MAX_SECRETS, 5_000));
  if (input.text !== undefined) {
    const hits = findSecrets(input.text).map((hit) => ({ ...hit, path: "<text>" }));
    return {
      root: null,
      scannedFiles: 1,
      count: hits.length,
      truncated: hits.length > limit,
      hits: hits.slice(0, limit),
    };
  }

  const root = resolve(input.root ?? process.cwd());
  assertRoot(root);
  const onlyPaths = combinePathFilters(
    input.since !== undefined || input.staged
      ? changedFiles({ root, ref: input.since, staged: input.staged })
      : undefined,
    input.files?.filter(Boolean),
  );
  const entries = filterSecretFiles(
    walkFiles({
      root,
      extraIgnore: input.ignore?.filter(Boolean),
      include: input.include?.filter(Boolean),
      maxFileBytes: input.maxFileBytes,
      defaultIgnores: input.defaultIgnores,
      allowSecretFiles: input.allowSecretFiles,
      onlyPaths,
    }),
    input.allowSecretFiles,
  );
  const hits: ScannedSecret[] = [];
  for (const entry of entries) {
    for (const hit of findSecrets(entry.content)) {
      hits.push({ ...hit, path: entry.path });
    }
  }
  return {
    root,
    scannedFiles: entries.length,
    count: hits.length,
    truncated: hits.length > limit,
    hits: hits.slice(0, limit),
  };
}

export interface DiffContextInput {
  /** Directory or JSON pack to use as the baseline. */
  before: string;
  /** Directory or JSON pack to compare against the baseline. */
  after: string;
  include?: string[];
  ignore?: string[];
  maxFileBytes?: number;
  defaultIgnores?: boolean;
}

export interface DiffContextOutput {
  diff: SnapshotDiff;
  report: string;
}

export function diffContext(input: DiffContextInput): DiffContextOutput {
  const options = {
    include: input.include?.filter(Boolean),
    ignore: input.ignore?.filter(Boolean),
    maxFileBytes: input.maxFileBytes,
    defaultIgnores: input.defaultIgnores,
  };
  const before = readSnapshotPair(resolve(input.before), resolve(input.after), options);
  const diff = diffSnapshots(before.before, before.after);
  return { diff, report: formatDiff(diff) };
}

export function estimateTextTokens(text: string): number {
  return estimateTokens(text);
}

export interface StatsContextInput {
  root?: string;
  top?: number;
  include?: string[];
  ignore?: string[];
  maxFileBytes?: number;
  /** Apply the built-in noise ignores. Defaults to true. Secret files are always skipped. */
  defaultIgnores?: boolean;
  /** Only scan files changed since this git ref. */
  since?: string;
  /** Compare the index instead of the working tree. */
  staged?: boolean;
  /** Keep only these exact paths (relative to root); composes with since/staged. */
  files?: string[];
}

/**
 * What a pack of `root` would contain, without rendering it: file count,
 * bytes, estimated tokens, secret-like hits, extensions, and the largest
 * files. Mirrors the CLI `ctxpack stats` and shares its walker options.
 */
export function statsContext(input: StatsContextInput = {}): RepoStats {
  const root = resolve(input.root ?? process.cwd());
  const onlyPaths = combinePathFilters(
    input.since !== undefined || input.staged
      ? changedFiles({ root, ref: input.since, staged: input.staged })
      : undefined,
    input.files?.filter(Boolean),
  );
  return collectStats({
    root,
    top: input.top,
    include: input.include?.filter(Boolean),
    ignore: input.ignore?.filter(Boolean),
    maxFileBytes: input.maxFileBytes,
    defaultIgnores: input.defaultIgnores,
    onlyPaths,
  });
}
