import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { IgnorePattern } from "./gitignore.js";
import { estimateTokens } from "./tokens.js";
import { pack } from "./pack.js";
import { compareCodeUnits } from "./order.js";
import { displayPath } from "./walk.js";

export interface SnapshotFile {
  path: string;
  tokens: number;
  size: number;
  content: string;
  /**
   * SHA-256 of the whole file when `content` is truncated. Two files that
   * share the first `maxFileBytes` bytes are otherwise indistinguishable, so
   * a change beyond the truncation limit would be reported as unchanged.
   */
  digest?: string;
}

export interface Snapshot {
  root: string;
  /** Sum of the per-file token estimates, so packs and directories compare. */
  tokens: number;
  files: SnapshotFile[];
}

export type FileStatus = "added" | "removed" | "changed";

export interface FileChange {
  path: string;
  status: FileStatus;
  beforeTokens?: number;
  afterTokens?: number;
}

export interface SnapshotDiff {
  before: { root: string; files: number; tokens: number };
  after: { root: string; files: number; tokens: number };
  fileDelta: number;
  tokenDelta: number;
  added: FileChange[];
  removed: FileChange[];
  changed: FileChange[];
  unchanged: number;
}

/**
 * Options for a directory side. JSON pack sides already carry the filters
 * they were written with, so these only affect a directory.
 */
export interface SnapshotOptions {
  maxTokens?: number;
  include?: string[];
  ignore?: IgnorePattern[];
  maxFileBytes?: number;
  defaultIgnores?: boolean;
  /** CLI-only escape hatch for the secret-file denylist. */
  allowSecretFiles?: boolean;
  /**
   * Absolute paths that must never be packed when a side is a directory - the
   * other side's JSON pack when it lives inside the compared tree is an
   * input, not part of it.
   */
  skipPaths?: string[];
}

/**
 * Read a snapshot from a directory or from a JSON pack written by
 * `ctxpack --format json`.
 *
 * A directory is packed in memory without a token budget by default, so the
 * diff sees every file: a budget would drop files by rank and could turn a
 * small edit into phantom added/removed entries. Pass `maxTokens` to compare
 * a deliberately budgeted view instead. The walker filters (`include`,
 * `ignore`, `maxFileBytes`, `defaultIgnores`) mirror the CLI flags of the
 * same name so a directory side matches a pack produced with them.
 */
export function readSnapshot(path: string, options: SnapshotOptions = {}): Snapshot {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(path).isDirectory();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read ${path}: ${message}`);
  }
  if (isDirectory) {
    const result = pack({
      root: path,
      maxTokens: options.maxTokens ?? Number.MAX_SAFE_INTEGER,
      include: options.include?.filter(Boolean),
      extraIgnore: options.ignore?.filter(Boolean),
      maxFileBytes: options.maxFileBytes,
      defaultIgnores: options.defaultIgnores,
      allowSecretFiles: options.allowSecretFiles,
      skipPaths: options.skipPaths,
    });
    const files = result.files.map((file) => ({
      path: file.path,
      tokens: file.tokens,
      size: file.size,
      content: file.content,
      // Only a truncated entry needs a second look: a full entry's content is
      // already the whole file. Hashing stays O(1) in memory and most files
      // are below the cap, so a diff does not pay for it twice.
      ...(file.truncated
        ? { digest: hashFile(file.sourcePath ?? join(path, file.path)) }
        : {}),
    }));
    return { root: path, tokens: sumTokens(files), files };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid JSON in ${path}: ${message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} is not a ctxpack JSON pack`);
  }
  const packJson = parsed as { root?: unknown; files?: unknown };
  if (!Array.isArray(packJson.files)) {
    throw new Error(`${path} is not a ctxpack JSON pack (missing files array)`);
  }
  const files: SnapshotFile[] = packJson.files.map((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`${path}: files[${index}] is not an object`);
    }
    const file = entry as { path?: unknown; content?: unknown; tokens?: unknown; size?: unknown };
    if (typeof file.path !== "string" || typeof file.content !== "string") {
      throw new Error(`${path}: files[${index}] needs string path and content`);
    }
    // Integers only: ctxpack writes integer estimates and byte counts, and
    // the MCP diff_context output schema declares them as integers. A
    // fractional value would pass here and then fail the protocol's output
    // validation, so reject it where the offending file can be named.
    const tokens = file.tokens === undefined ? estimateTokens(file.content) : file.tokens;
    if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 0) {
      throw new Error(`${path}: files[${index}].tokens must be a non-negative integer`);
    }
    const size = file.size === undefined ? Buffer.byteLength(file.content) : file.size;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
      throw new Error(`${path}: files[${index}].size must be a non-negative integer`);
    }
    return {
      path: file.path,
      tokens,
      size,
      content: file.content,
    };
  });
  files.sort((a, b) => compareCodeUnits(a.path, b.path));
  return {
    root: typeof packJson.root === "string" ? packJson.root : path,
    tokens: sumTokens(files),
    files,
  };
}

function sumTokens(files: SnapshotFile[]): number {
  return files.reduce((total, file) => total + file.tokens, 0);
}

/**
 * Read both sides of a diff. A directory side is packed without the other
 * side when that one is a file inside it: a JSON pack written into the
 * directory it snapshots is an input, not part of the tree, and would
 * otherwise show up as a removed file and skew the token totals. Two
 * directories are left alone - one may legitimately contain the other.
 */
export function readSnapshotPair(
  beforePath: string,
  afterPath: string,
  options: SnapshotOptions = {},
): { before: Snapshot; after: Snapshot } {
  const skipFor = (side: string, other: string): string[] => {
    try {
      if (statSync(side).isDirectory() && !statSync(other).isDirectory()) return [other];
    } catch {
      // An unreadable side is reported by readSnapshot with its own message.
    }
    return [];
  };
  return {
    before: readSnapshot(beforePath, { ...options, skipPaths: skipFor(beforePath, afterPath) }),
    after: readSnapshot(afterPath, { ...options, skipPaths: skipFor(afterPath, beforePath) }),
  };
}

const HASH_BUFFER = 64 * 1024;

/** SHA-256 of a file, read in fixed-size blocks so huge files stay bounded. */
function hashFile(path: string | Buffer): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(HASH_BUFFER);
    let read: number;
    while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * A file changed when its size, its packed content, or (for a truncated entry)
 * its full-file digest differs. Size catches a change past the truncation
 * limit when one side is a JSON pack, which carries no digest.
 */
function fileChanged(before: SnapshotFile, after: SnapshotFile): boolean {
  if (before.size !== after.size || before.content !== after.content) return true;
  return before.digest !== undefined && after.digest !== undefined && before.digest !== after.digest;
}

/** Compare two snapshots by path and packed content. */
export function diffSnapshots(before: Snapshot, after: Snapshot): SnapshotDiff {
  const beforeByPath = new Map(before.files.map((file) => [file.path, file]));
  const afterByPath = new Map(after.files.map((file) => [file.path, file]));
  const added: FileChange[] = [];
  const removed: FileChange[] = [];
  const changed: FileChange[] = [];
  let unchanged = 0;

  for (const [path, oldFile] of beforeByPath) {
    const newFile = afterByPath.get(path);
    if (!newFile) {
      removed.push({ path, status: "removed", beforeTokens: oldFile.tokens });
    } else if (fileChanged(oldFile, newFile)) {
      changed.push({
        path,
        status: "changed",
        beforeTokens: oldFile.tokens,
        afterTokens: newFile.tokens,
      });
    } else {
      unchanged += 1;
    }
  }
  for (const [path, newFile] of afterByPath) {
    if (!beforeByPath.has(path)) {
      added.push({ path, status: "added", afterTokens: newFile.tokens });
    }
  }
  const byPath = (a: FileChange, b: FileChange): number => compareCodeUnits(a.path, b.path);
  added.sort(byPath);
  removed.sort(byPath);
  changed.sort(byPath);

  return {
    before: { root: before.root, files: before.files.length, tokens: before.tokens },
    after: { root: after.root, files: after.files.length, tokens: after.tokens },
    fileDelta: after.files.length - before.files.length,
    tokenDelta: after.tokens - before.tokens,
    added,
    removed,
    changed,
    unchanged,
  };
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

/** Human-readable report. */
export function formatDiff(diff: SnapshotDiff): string {
  const lines = [
    `before  ${displayPath(diff.before.root)}  files=${diff.before.files}  tokens≈${diff.before.tokens}`,
    `after   ${displayPath(diff.after.root)}  files=${diff.after.files}  tokens≈${diff.after.tokens}`,
    `delta   files=${signed(diff.fileDelta)}  tokens≈${signed(diff.tokenDelta)}`,
    "",
  ];
  for (const file of diff.added) lines.push(`added    ${displayPath(file.path)}  +${file.afterTokens}`);
  for (const file of diff.removed) lines.push(`removed  ${displayPath(file.path)}  -${file.beforeTokens}`);
  for (const file of diff.changed) {
    lines.push(`changed  ${displayPath(file.path)}  ${file.beforeTokens} → ${file.afterTokens}`);
  }
  if (!diff.added.length && !diff.removed.length && !diff.changed.length) {
    lines.push("no changes");
  } else {
    lines.push(`unchanged ${diff.unchanged} file(s)`);
  }
  return lines.join("\n") + "\n";
}
