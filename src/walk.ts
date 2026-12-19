import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isUtf8 } from "node:buffer";
import { join, extname, resolve, sep, basename, dirname } from "node:path";
import { compareCodeUnits } from "./order.js";
import { escapeControlChars, quotePathBytes } from "./escape.js";
import { normalizeListedPath } from "./pathlist.js";
import {
  compileIgnorePatterns,
  defaultIgnoreRules,
  exclusionRule,
  isIncluded,
  loadAncestorIgnoreRules,
  loadIgnoreRules,
  loadNestedIgnore,
  toRelative,
  type IgnoreRule,
} from "./gitignore.js";

const BINARY_EXT = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".7z",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".wasm",
]);

export interface WalkOptions {
  root: string;
  extraIgnore?: string[];
  maxFileBytes?: number;
  include?: string[];
  /**
   * Apply the built-in noise ignores (node_modules, dist, lockfiles).
   * Defaults to true; `.gitignore` and `extraIgnore` always apply. Secret
   * files are filtered by the packing surfaces above this walker. Set false
   * together with a narrow `include` to reach a generated file.
   */
  defaultIgnores?: boolean;
  /**
   * CLI-only escape hatch: when true, the walker's legacy default entries for
   * .env files are not applied. The packing surfaces still enforce the hard
   * secret-file denylist unless they also pass this.
   */
  allowSecretFiles?: boolean;
  /**
   * Absolute paths that must never be packed, e.g. the file the CLI is about
   * to write. Applied before ignore/include rules so an explicit `--include`
   * cannot bring them back.
   */
  skipPaths?: string[];
  /**
   * Exact relative paths to keep, e.g. the files changed since a git ref.
   * Unlike `include`, these are literal paths, so a filename containing `[`
   * or `*` is matched as-is. An empty array keeps nothing.
   */
  onlyPaths?: string[];
  /**
   * Diagnostic hook: called once for every path the walk skips, with the
   * reason. A pruned directory is reported once, not per descendant. The
   * walk itself is unchanged; the CLI uses this for `--verbose`.
   */
  onSkip?: (skip: SkippedPath) => void;
}

export type SkipReason =
  | "ignored"
  | "secret"
  | "binary"
  | "include"
  | "only-paths"
  | "skip-path"
  | "invalid-name"
  | "unreadable"
  | "outside-root"
  | "dangling"
  | "seen"
  | "not-file";

export interface SkippedPath {
  /**
   * Path relative to the walk root, `/`-separated. A name that is not valid
   * UTF-8 cannot be carried as a path string, so for "invalid-name" this is
   * git's C-style quoted form of the raw bytes (e.g. `"bad\377name.txt"`).
   */
  path: string;
  reason: SkipReason;
  /** The ignore pattern that excluded the path, when reason is "ignored". */
  pattern?: string;
}

export interface FileEntry {
  path: string;
  absPath: string;
  /**
   * Resolved target when this entry came through a file symlink. The path is
   * the link's name, so name-based filters must look at both.
   */
  realPath?: string;
  size: number;
  content: string;
  truncated: boolean;
}

interface WalkContext {
  root: string;
  rootReal: string;
  maxBytes: number;
  includeRules: IgnoreRule[] | undefined;
  extraRules: IgnoreRule[];
  skipPaths: Set<string>;
  /** skipPaths resolved to the real location the walker reports. */
  skipRealPaths: Set<string>;
  onlyPaths: Set<string> | undefined;
  files: FileEntry[];
  seen: Set<string>;
  onSkip?: (skip: SkippedPath) => void;
  /**
   * Symlinked directories are visited after the real tree, so a directory that
   * is reachable both directly and through a link is packed under its real
   * path no matter which one the depth-first walk meets first.
   */
  pendingLinks: Array<{ dir: string; rules: IgnoreRule[]; target: string }>;
}

export function walkFiles(options: WalkOptions): FileEntry[] {
  if (
    options.maxFileBytes !== undefined &&
    (!Number.isInteger(options.maxFileBytes) || options.maxFileBytes <= 0)
  ) {
    throw new Error("maxFileBytes must be a positive integer");
  }
  const root = options.root;
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return [];
  }
  // Rules above the packed root (a parent .gitignore, .git/info/exclude) have
  // the lowest precedence after the built-in defaults, exactly like git.
  // Resolve the root first: a symlinked root must read the rules of its real
  // location, which is the path git itself sees after getcwd().
  const ancestor = loadAncestorIgnoreRules(rootReal);
  // An ignored ancestor is pruned by git: nothing below it is ever reached,
  // even when a deeper .gitignore would try to re-include something.
  if (ancestor.excluded) return [];
  const rules = [
    ...(options.defaultIgnores !== false
      ? defaultIgnoreRules(options.allowSecretFiles !== true)
      : []),
    ...ancestor.rules,
    ...loadIgnoreRules(root, { defaults: false }),
  ];
  const extraRules = compileIgnorePatterns(options.extraIgnore ?? []);
  const include = (options.include ?? [])
    .map((pattern) => pattern.replace(/^\.\//, ""))
    .filter(Boolean);
  const includeRules = include.length ? compileIgnorePatterns(include) : undefined;
  const context: WalkContext = {
    root,
    rootReal,
    maxBytes: options.maxFileBytes ?? 200_000,
    includeRules,
    extraRules,
    skipPaths: new Set((options.skipPaths ?? []).map((path) => resolve(path))),
    skipRealPaths: new Set((options.skipPaths ?? []).map(canonicalPath)),
    onlyPaths: options.onlyPaths
      ? new Set(options.onlyPaths.map(normalizeListedPath))
      : undefined,
    files: [],
    seen: new Set(),
    pendingLinks: [],
    onSkip: options.onSkip,
  };
  visit(root, rules, context, rootReal, true);
  // Only now is every real directory marked as seen. Walking the queued links
  // afterwards means a link can never claim a path that exists directly.
  // Visiting a queued link may queue more links, so the loop grows with it.
  for (let index = 0; index < context.pendingLinks.length; index += 1) {
    const link = context.pendingLinks[index];
    visit(link.dir, link.rules, context, link.target);
  }
  context.files.sort((a, b) => compareCodeUnits(a.path, b.path));
  return context.files;
}

function isWithin(root: string, target: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

/**
 * The path the walker would report for `path`. A directory reachable both
 * directly and through a symlink is packed once, under its real path, so a
 * skip path must be compared in the same space or `-o link/out.md` would pack
 * the previous output (the walker sees `sub/out.md`). A path that does not
 * exist yet is resolved through its parent, and an existing file or symlink
 * resolves completely.
 */
function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

function visit(
  dir: string,
  rules: IgnoreRule[],
  context: WalkContext,
  dirReal: string,
  isRoot = false,
): void {
  // `dirReal` is resolved incrementally by the caller: a real directory can
  // only append its name to the parent's real path, so the walk no longer
  // calls realpathSync (O(depth) syscalls) for every directory. Only symlinks
  // are resolved, and they are rare. A symlink may still point outside the
  // requested root or back into a directory we already walked; skip both.
  const relDir = toRelative(context.root, dir);
  if (!isWithin(context.rootReal, dirReal)) {
    reportSkip(context, relDir, "outside-root");
    return;
  }
  if (context.seen.has(dirReal)) {
    reportSkip(context, relDir, "seen");
    return;
  }
  context.seen.add(dirReal);

  let entries;
  try {
    // Raw names: on POSIX a directory entry is an arbitrary byte string, and
    // decoding it as UTF-8 first would turn an invalid name into U+FFFD, which
    // then fails to open (the file is readable, the decoded name is not).
    entries = readdirSync(dir, { withFileTypes: true, encoding: "buffer" });
  } catch (error) {
    // An unreadable subdirectory is a skip: the rest of the tree is still
    // worth packing. The root the caller asked for is not optional, though:
    // returning no files would turn a permissions problem (or a wrong path)
    // into a successful, empty context.
    if (isRoot) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`cannot read root directory: ${dir}: ${message}`);
    }
    reportSkip(context, relDir, "unreadable");
    return;
  }

  // A valid name decodes and re-encodes to the same bytes; everything else is
  // kept only to be reported, never opened under its lossy spelling.
  const named = entries.map((entry) => ({
    entry,
    name: entry.name.toString("utf8"),
    valid: isUtf8(entry.name),
  }));
  // The root .gitignore is already part of `rules`; do not load it twice.
  // Checking the already-read directory listing avoids an existsSync (a full
  // path resolution) for every directory.
  const hasNestedIgnore = named.some((item) => item.name === ".gitignore");
  const nested = relDir === "." || !hasNestedIgnore ? [] : loadNestedIgnore(dir, relDir);
  // `--ignore` comes after nested rules so it keeps the documented last word.
  const localRules = [...rules, ...nested, ...context.extraRules];

  // readdir order is filesystem-dependent. Sort for a stable pack, and visit
  // real entries before symlinks so a directory reachable both ways is packed
  // under its real path instead of whichever link the OS listed first.
  const ordered = named.sort(
    (a, b) =>
      Number(a.entry.isSymbolicLink()) - Number(b.entry.isSymbolicLink()) ||
      compareCodeUnits(a.name, b.name),
  );

  for (const { entry, name, valid } of ordered) {
    if (!valid) {
      // The name cannot be addressed by any path surface (a pack path,
      // --files-from, the JSON output), so packing it under a lossy spelling
      // would misname it. Report the exact bytes instead of "unreadable".
      const quoted = quotePathBytes(entry.name);
      reportSkip(context, relDir === "." ? quoted : `${relDir}/${quoted}`, "invalid-name");
      continue;
    }
    // `.git` is never user content: git refuses to track anything inside it,
    // so a `.gitignore` negation (`!**`) must not pack it either.
    if (name === ".git") continue;
    const abs = join(dir, name);
    const absReal = join(dirReal, name);
    const rel = toRelative(context.root, abs);
    // The CLI points this at its own --out / --summary file: a previous run's
    // output must not become part of the next pack. Compare both the literal
    // path and the real one the walker reports (see canonicalPath).
    if (
      context.skipPaths.size > 0 &&
      (context.skipPaths.has(resolve(abs)) || context.skipRealPaths.has(absReal))
    ) {
      reportSkip(context, rel, "skip-path");
      continue;
    }
    const symlink = entry.isSymbolicLink();
    let isDir = entry.isDirectory();
    if (symlink) {
      try {
        isDir = statSync(abs).isDirectory();
      } catch {
        reportSkip(context, rel, "dangling");
        continue; // dangling link
      }
    }
    const excludedBy = exclusionRule(rel, localRules, isDir);
    if (excludedBy) {
      reportSkip(context, rel, "ignored", excludedBy.pattern);
      continue;
    }
    if (isDir) {
      if (symlink) {
        let target: string;
        try {
          target = realpathSync(abs);
        } catch {
          reportSkip(context, rel, "dangling");
          continue; // dangling link
        }
        context.pendingLinks.push({ dir: abs, rules: localRules, target });
      } else {
        visit(abs, localRules, context, join(dirReal, name));
      }
      continue;
    }
    let linkTarget: string | undefined;
    if (symlink) {
      // Follow file links only when they stay inside the requested root.
      let target: string;
      try {
        target = realpathSync(abs);
      } catch {
        reportSkip(context, rel, "dangling");
        continue;
      }
      if (!isWithin(context.rootReal, target)) {
        reportSkip(context, rel, "outside-root");
        continue;
      }
      // Another name for the file we are about to write is still that file.
      if (context.skipRealPaths.has(target)) {
        reportSkip(context, rel, "skip-path");
        continue;
      }
      linkTarget = target;
    }
    if (context.onlyPaths && !context.onlyPaths.has(rel)) {
      reportSkip(context, rel, "only-paths");
      continue;
    }
    if (context.includeRules && !isIncluded(rel, context.includeRules)) {
      reportSkip(context, rel, "include");
      continue;
    }
    if (BINARY_EXT.has(extname(name).toLowerCase())) {
      reportSkip(context, rel, "binary");
      continue;
    }
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      reportSkip(context, rel, "unreadable");
      continue;
    }
    if (!stat.isFile()) {
      reportSkip(context, rel, "not-file");
      continue;
    }
    let raw: Buffer;
    let truncated: boolean;
    try {
      const capped = readCapped(abs, stat.size, context.maxBytes);
      raw = capped.content;
      truncated = capped.truncated;
    } catch {
      reportSkip(context, rel, "unreadable");
      continue;
    }
    if (looksBinary(raw)) {
      reportSkip(context, rel, "binary");
      continue;
    }
    const end = truncated ? truncationEnd(raw) : raw.length;
    context.files.push({
      path: rel,
      absPath: abs,
      ...(linkTarget === undefined ? {} : { realPath: linkTarget }),
      size: stat.size,
      content: raw.subarray(0, end).toString("utf8"),
      truncated,
    });
  }
}

function reportSkip(
  context: WalkContext,
  path: string,
  reason: SkipReason,
  pattern?: string,
): void {
  context.onSkip?.({ path, reason, ...(pattern === undefined ? {} : { pattern }) });
}

/**
 * Read at most `maxBytes` from disk. Truncating after `readFileSync` would
 * allocate the whole file first, which can exhaust memory on huge inputs.
 */
function readCapped(
  abs: string,
  size: number,
  maxBytes: number,
): { content: Buffer; truncated: boolean } {
  if (size <= maxBytes) {
    const content = readFileSync(abs);
    // Guard against a file that grew between stat and read.
    if (content.length <= maxBytes) return { content, truncated: false };
    return { content: content.subarray(0, maxBytes), truncated: true };
  }
  const fd = openSync(abs, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    let read = 0;
    while (read < maxBytes) {
      const n = readSync(fd, buffer, read, maxBytes - read, read);
      if (n === 0) break;
      read += n;
    }
    return { content: buffer.subarray(0, read), truncated: true };
  } finally {
    closeSync(fd);
  }
}

/**
 * Where a truncated read ends: on a complete UTF-8 character and, when one
 * fits, on a complete line. A source file cut mid-line is half a statement;
 * the last newline inside the cap is a safer seam. The newline must sit in
 * the second half of the kept bytes, so a short first line followed by one
 * huge line does not throw away nearly the whole cap. A file with no newline
 * (a minified bundle, one-line JSON) keeps the full byte-boundary cut.
 */
function truncationEnd(buffer: Buffer): number {
  const end = utf8Boundary(buffer, buffer.length);
  if (end <= 0) return end;
  const newline = buffer.lastIndexOf(0x0a, end - 1);
  return newline >= end / 2 ? newline + 1 : end;
}

/** Offset of the end of the last complete UTF-8 sequence at or before `end`. */
function utf8Boundary(buffer: Buffer, end: number): number {
  let lead = Math.min(end, buffer.length) - 1;
  while (lead >= 0 && (buffer[lead] & 0b1100_0000) === 0b1000_0000) lead -= 1;
  if (lead < 0) return 0;
  return lead + utf8Length(buffer[lead]) <= end ? Math.min(end, buffer.length) : lead;
}

function utf8Length(lead: number): number {
  if (lead < 0x80) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8000));
  if (sample.includes(0)) return true;
  let weird = 0;
  for (const byte of sample) {
    if (byte < 7 || (byte > 14 && byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) {
      weird += 1;
    }
  }
  return weird / sample.length > 0.3;
}

/**
 * A path can contain any byte except NUL and `/` on POSIX, including a
 * newline. The tree and markdown headings are line-oriented display text, so
 * control characters are shown escaped instead of breaking them into extra
 * lines.
 */
export function displayPath(path: string): string {
  return escapeControlChars(path);
}

export function buildTree(paths: string[]): string {
  // Null-prototype nodes keep `__proto__`, `constructor`, and friends as
  // ordinary keys; a plain object would walk into Object.prototype and write
  // there, polluting every object in the process.
  const root: Record<string, unknown> = Object.create(null);
  for (const path of paths) {
    const parts = path.split("/");
    let node = root;
    for (const part of parts) {
      node[part] ??= Object.create(null);
      node = node[part] as Record<string, unknown>;
    }
  }
  return renderTree(root, "").join("\n");
}

function renderTree(node: Record<string, unknown>, prefix: string): string[] {
  const names = Object.keys(node).sort(compareCodeUnits);
  const lines: string[] = [];
  names.forEach((name, index) => {
    const last = index === names.length - 1;
    const branch = last ? "└── " : "├── ";
    lines.push(`${prefix}${branch}${displayPath(name)}`);
    const child = node[name] as Record<string, unknown>;
    if (Object.keys(child).length > 0) {
      const next = prefix + (last ? "    " : "│   ");
      lines.push(...renderTree(child, next));
    }
  });
  return lines;
}
