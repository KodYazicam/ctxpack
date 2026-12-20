import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import { isUtf8 } from "node:buffer";
import { join, extname, resolve, sep } from "node:path";
import { compareCodeUnits } from "./order.js";
import { canonicalPath } from "./samefile.js";
import { escapeControlChars } from "./escape.js";
import { displayComponent, displayPathBytes, splitPathBytes } from "./rawpath.js";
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
  type IgnorePattern,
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
  extraIgnore?: IgnorePattern[];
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
  | "unreadable"
  | "outside-root"
  | "dangling"
  | "seen"
  | "not-file";

export interface SkippedPath {
  /**
   * Path relative to the walk root, `/`-separated. A component that is not
   * valid UTF-8 is carried in git's C-style quoted form of the raw bytes
   * (e.g. `"bad\377name.txt"`), the same form the pack uses.
   */
  path: string;
  reason: SkipReason;
  /** The ignore pattern that excluded the path, when reason is "ignored". */
  pattern?: string;
}

export interface FileEntry {
  path: string;
  /**
   * Absolute filesystem path. A path whose name is not valid UTF-8 cannot be
   * carried as a string, so it stays a Buffer (which Node's fs accepts).
   */
  absPath: string | Buffer;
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
  pendingLinks: Array<{
    dir: string | Buffer;
    rules: IgnoreRule[];
    target: string | Buffer;
    relParts: string[];
  }>;
}

export function walkFiles(options: WalkOptions): FileEntry[] {
  if (
    options.maxFileBytes !== undefined &&
    (!Number.isInteger(options.maxFileBytes) || options.maxFileBytes <= 0)
  ) {
    throw new Error("maxFileBytes must be a positive integer");
  }
  // An absolute root keeps every fs path absolute, so the CLI's resolved
  // --out / --summary skip paths compare byte-for-byte with what the walk sees.
  const root = resolve(options.root);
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
  visit(root, rules, context, rootReal, [], true);
  // Only now is every real directory marked as seen. Walking the queued links
  // afterwards means a link can never claim a path that exists directly.
  // Visiting a queued link may queue more links, so the loop grows with it.
  for (let index = 0; index < context.pendingLinks.length; index += 1) {
    const link = context.pendingLinks[index];
    visit(link.dir, link.rules, context, link.target, link.relParts);
  }
  context.files.sort((a, b) => compareCodeUnits(a.path, b.path));
  return context.files;
}

const SEP_BYTES = Buffer.from(sep);

function isWithin(root: string, target: string | Buffer): boolean {
  if (typeof target === "string") {
    if (target === root) return true;
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    return target.startsWith(prefix);
  }
  // Byte paths only appear below the root, so the root itself is valid UTF-8
  // and can be compared as its exact bytes.
  const rootBytes = Buffer.from(root, "utf8");
  if (root.endsWith(sep)) {
    return (
      target.length >= rootBytes.length && target.subarray(0, rootBytes.length).equals(rootBytes)
    );
  }
  if (target.equals(rootBytes)) return true;
  const prefix = Buffer.concat([rootBytes, SEP_BYTES]);
  return target.length >= prefix.length && target.subarray(0, prefix.length).equals(prefix);
}

/** The raw bytes of a path that may already be a Buffer. */
function asBuffer(path: string | Buffer): Buffer {
  return typeof path === "string" ? Buffer.from(path, "utf8") : path;
}

/**
 * Join a directory and a directory-entry name. A valid name keeps the plain
 * string path (the common case); an invalid one stays a Buffer so the fs call
 * addresses the exact bytes Node received from the kernel.
 */
function joinRaw(dir: string | Buffer, name: Buffer): string | Buffer {
  if (typeof dir === "string" && isUtf8(name)) return join(dir, name.toString("utf8"));
  return Buffer.concat([asBuffer(dir), SEP_BYTES, name]);
}

/** A Set key for a path that may carry arbitrary bytes. */
function pathKey(path: string | Buffer): string {
  return typeof path === "string" ? path : `\0${path.toString("latin1")}`;
}

const DOT = Buffer.from(".");
const DOTDOT = Buffer.from("..");
const DOT_GIT = Buffer.from(".git");
const SLASH = Buffer.from("/");

/**
 * True when a resolved symlink target below the root passes through a `.git`
 * directory. The walk skips an entry named `.git` at any depth, but a symlink
 * is judged by its target, not by its name: without this a tracked
 * `link -> .git` would pack git's own storage (config, hooks, objects) into the
 * context. Only the part below the root counts, so an explicit `ctxpack .git`
 * still packs what the user asked for.
 */
function isInsideGitDir(root: string, target: string | Buffer): boolean {
  if (!isWithin(root, target)) return false;
  const rootBytes = Buffer.from(root.endsWith(sep) ? root.slice(0, -sep.length) : root, "utf8");
  const targetBytes = asBuffer(target);
  return splitPathBytes(targetBytes.subarray(rootBytes.length)).some((part) =>
    part.equals(DOT_GIT),
  );
}

/** Join raw `/`-separated path components. */
function joinBytes(parts: Buffer[], absolute: boolean): Buffer {
  const body = parts.flatMap((part, index) => (index === 0 ? [part] : [SLASH, part]));
  return Buffer.concat(absolute ? [SLASH, ...body] : body);
}

/** Lexically resolve `.` and `..` in a raw `/`-separated path. */
function normalizeBytes(path: Buffer): Buffer {
  const absolute = path[0] === 0x2f;
  const parts: Buffer[] = [];
  for (const part of splitPathBytes(path)) {
    if (part.length === 0 || part.equals(DOT)) continue;
    if (part.equals(DOTDOT)) {
      if (parts.length > 0 && !parts[parts.length - 1].equals(DOTDOT)) parts.pop();
      else if (!absolute) parts.push(part);
      continue;
    }
    parts.push(part);
  }
  return joinBytes(parts, absolute);
}

/**
 * `realpath -m` for a raw path. The longest existing prefix is resolved by the
 * kernel, so every link in it is followed before a `..` is applied (with
 * `link -> real/deep`, `link/../x` names `real/x`, not `x`); the missing tail
 * is then appended with `.` and `..` folded lexically, which is what the
 * kernel would do there too - nothing in it exists, so nothing in it can be a
 * link. Resolving the whole path lexically first is what the walker used to
 * do, and it let a link target step out of the root while still reading as
 * inside it.
 */
function canonicalBytes(path: Buffer): Buffer {
  const absolute = path.length > 0 && path[0] === 0x2f;
  const parts = splitPathBytes(path).filter((part) => part.length > 0);
  for (let end = parts.length; end >= 0; end -= 1) {
    let resolved: Buffer;
    try {
      // Buffer in, Buffer out: a component that is not valid UTF-8 is carried
      // exactly, and the kernel resolves the prefix as it really is. The
      // native binding is the C library's realpath(): Node's JS fallback
      // collapses `..` lexically before following a link on the way, exactly
      // the bug this function exists to avoid.
      resolved = (realpathSync.native ?? realpathSync)(
        joinBytes(parts.slice(0, end), absolute),
        { encoding: "buffer" },
      );
    } catch {
      continue;
    }
    const tail = parts.slice(end);
    if (tail.length === 0) return resolved;
    return normalizeBytes(Buffer.concat([resolved, ...tail.flatMap((part) => [SLASH, part])]));
  }
  return normalizeBytes(path);
}

/**
 * The real target of a symlink. `realpathSync` cannot resolve a link whose own
 * name, or whose target, is not valid UTF-8 (it decodes the path on the way),
 * so the link target is read as raw bytes, joined with the already-resolved
 * directory, and resolved component by component. The result is a string when
 * it is valid UTF-8 and a Buffer (the exact bytes) when it is not.
 */
function linkTargetPath(link: string | Buffer, dirReal: string | Buffer): string | Buffer {
  let target: Buffer;
  try {
    // Raw bytes, never a decoded string: `tgt\xff` decoded as UTF-8 is
    // `tgt\uFFFD`, a different path. The `seen` set would then hold two keys
    // for one directory and pack it twice, once directly and once through the
    // link, which the walker contract forbids.
    target = readlinkSync(link, { encoding: "buffer" });
  } catch {
    return asBuffer(link);
  }
  const absolute = target.length > 0 && target[0] === 0x2f;
  const joined = absolute ? target : Buffer.concat([asBuffer(dirReal), SEP_BYTES, target]);
  const resolved = canonicalBytes(joined);
  return isUtf8(resolved) ? resolved.toString("utf8") : resolved;
}

/** Does the resolved string path name the same file as `path`? */
function sameResolvedPath(resolved: string, path: string | Buffer): boolean {
  if (typeof path === "string") return resolved === path;
  return Buffer.from(resolved, "utf8").equals(path);
}

/**
 * The path the walker would report for `path`. A directory reachable both
 * directly and through a symlink is packed once, under its real path, so a
 * skip path must be compared in the same space or `-o link/out.md` would pack
 * the previous output (the walker sees `sub/out.md`). The resolver lives in
 * samefile.ts: it follows links left to right, so `-o link/../out.md` names
 * the same file here as it does for the write.
 */

/**
 * One directory being walked, with the entries still to process. The walk
 * keeps these frames on an explicit stack instead of the call stack: a
 * hostile repository may nest directories as deep as the filesystem allows
 * (a 4096-byte PATH_MAX holds thousands of levels), which is deeper than the
 * JS call stack.
 */
interface WalkFrame {
  dir: string | Buffer;
  dirReal: string | Buffer;
  relParts: string[];
  /** Rules that apply below this directory: its own .gitignore plus --ignore. */
  localRules: IgnoreRule[];
  ordered: Array<{
    entry: Dirent<Buffer>;
    name: Buffer;
    decoded: string;
    valid: boolean;
    display: string;
  }>;
  index: number;
}

/**
 * Prepare one directory for the walk: resolve it against the root, mark it
 * seen, read it, and compile its rules. Returns null when the directory is
 * skipped or unreadable; the root itself is not optional and throws instead.
 */
function enter(
  dir: string | Buffer,
  rules: IgnoreRule[],
  context: WalkContext,
  dirReal: string | Buffer,
  relParts: string[],
  isRoot: boolean,
): WalkFrame | null {
  // `dirReal` is resolved incrementally by the caller: a real directory can
  // only append its name to the parent's real path, so the walk no longer
  // calls realpathSync (O(depth) syscalls) for every directory. Only symlinks
  // are resolved, and they are rare. A symlink may still point outside the
  // requested root or back into a directory we already walked; skip both.
  // `relParts` carries one display component per level (a raw name that is not
  // valid UTF-8 is in git's quoted form), so a path below an invalid-named
  // directory is still described exactly.
  const relDir = relParts.length === 0 ? "." : relParts.join("/");
  if (!isWithin(context.rootReal, dirReal)) {
    reportSkip(context, relDir, "outside-root");
    return null;
  }
  const realKey = pathKey(dirReal);
  if (context.seen.has(realKey)) {
    reportSkip(context, relDir, "seen");
    return null;
  }
  context.seen.add(realKey);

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
    return null;
  }

  // A name is a byte string: keep the exact bytes for the fs calls and a
  // display form (git's C-style quoting when the bytes are not valid UTF-8)
  // for every path surface.
  const named = entries.map((entry) => {
    const name = entry.name;
    const valid = isUtf8(name);
    const decoded = name.toString("utf8");
    return { entry, name, valid, decoded, display: displayComponent(name) };
  });
  // The root .gitignore is already part of `rules`; do not load it twice.
  // Checking the already-read directory listing avoids an existsSync (a full
  // path resolution) for every directory.
  const hasNestedIgnore = named.some((item) => item.valid && item.decoded === ".gitignore");
  const nested = relDir === "." || !hasNestedIgnore ? [] : loadNestedIgnore(dir, relDir);
  // `--ignore` comes after nested rules so it keeps the documented last word.
  const localRules = [...rules, ...nested, ...context.extraRules];

  // readdir order is filesystem-dependent. Sort for a stable pack, and visit
  // real entries before symlinks so a directory reachable both ways is packed
  // under its real path instead of whichever link the OS listed first.
  const ordered = named.sort(
    (a, b) =>
      Number(a.entry.isSymbolicLink()) - Number(b.entry.isSymbolicLink()) ||
      compareCodeUnits(a.display, b.display),
  );
  return { dir, dirReal, relParts, localRules, ordered, index: 0 };
}

function visit(
  dir: string | Buffer,
  rules: IgnoreRule[],
  context: WalkContext,
  dirReal: string | Buffer,
  relParts: string[],
  isRoot = false,
): void {
  const first = enter(dir, rules, context, dirReal, relParts, isRoot);
  if (first === null) return;
  // Depth-first with an explicit stack: a directory is pushed on top and fully
  // walked before the next sibling, exactly like the recursion this replaced,
  // but without one call frame per level.
  const stack: WalkFrame[] = [first];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.index >= frame.ordered.length) {
      stack.pop();
      continue;
    }
    const { entry, name, decoded, valid, display } = frame.ordered[frame.index];
    frame.index += 1;
    // `.git` is never user content: git refuses to track anything inside it,
    // so a `.gitignore` negation (`!**`) must not pack it either.
    if (valid && decoded === ".git") continue;
    const abs = joinRaw(frame.dir, name);
    const absReal = joinRaw(frame.dirReal, name);
    const rel = [...frame.relParts, display].join("/");
    // The CLI points this at its own --out / --summary file: a previous run's
    // output must not become part of the next pack. Compare both the literal
    // path and the real one the walker reports (see canonicalPath).
    if (
      context.skipPaths.size > 0 &&
      ([...context.skipPaths].some((path) => sameResolvedPath(path, abs)) ||
        [...context.skipRealPaths].some((path) => sameResolvedPath(path, absReal)))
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
    const excludedBy = exclusionRule(rel, frame.localRules, isDir);
    if (excludedBy) {
      reportSkip(context, rel, "ignored", excludedBy.pattern);
      continue;
    }
    if (isDir) {
      if (symlink) {
        let target: string | Buffer;
        try {
          target = linkTargetPath(abs, frame.dirReal);
        } catch {
          reportSkip(context, rel, "dangling");
          continue; // dangling link
        }
        if (isInsideGitDir(context.rootReal, target)) {
          reportSkip(context, rel, "ignored", ".git");
          continue;
        }
        context.pendingLinks.push({
          dir: abs,
          rules: frame.localRules,
          target,
          relParts: [...frame.relParts, display],
        });
      } else {
        const child = enter(
          abs,
          frame.localRules,
          context,
          absReal,
          [...frame.relParts, display],
          false,
        );
        if (child !== null) stack.push(child);
      }
      continue;
    }
    let linkTarget: string | undefined;
    if (symlink) {
      // Follow file links only when they stay inside the requested root.
      let target: string | Buffer;
      try {
        target = linkTargetPath(abs, frame.dirReal);
      } catch {
        reportSkip(context, rel, "dangling");
        continue;
      }
      if (!isWithin(context.rootReal, target)) {
        reportSkip(context, rel, "outside-root");
        continue;
      }
      if (isInsideGitDir(context.rootReal, target)) {
        reportSkip(context, rel, "ignored", ".git");
        continue;
      }
      // Another name for the file we are about to write is still that file.
      if (
        context.skipRealPaths.size > 0 &&
        [...context.skipRealPaths].some((path) => sameResolvedPath(path, target))
      ) {
        reportSkip(context, rel, "skip-path");
        continue;
      }
      // The real path is only used for name-based filters (secret files), so
      // a byte path is carried in the same display form as the packed path.
      linkTarget = typeof target === "string" ? target : displayPathBytes(target);
    }
    if (context.onlyPaths && !context.onlyPaths.has(rel)) {
      reportSkip(context, rel, "only-paths");
      continue;
    }
    if (context.includeRules && !isIncluded(rel, context.includeRules)) {
      reportSkip(context, rel, "include");
      continue;
    }
    if (BINARY_EXT.has(extname(decoded).toLowerCase())) {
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
  abs: string | Buffer,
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
  const lines: string[] = [];
  // An explicit stack, like the walk: a path may be thousands of components
  // deep, and one call frame per level would overflow the JS stack.
  const stack: Array<{
    node: Record<string, unknown>;
    prefix: string;
    names: string[];
    index: number;
  }> = [{ node, prefix, names: Object.keys(node).sort(compareCodeUnits), index: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.index >= frame.names.length) {
      stack.pop();
      continue;
    }
    const name = frame.names[frame.index];
    frame.index += 1;
    const last = frame.index === frame.names.length;
    const branch = last ? "└── " : "├── ";
    lines.push(`${frame.prefix}${branch}${displayPath(name)}`);
    const child = frame.node[name] as Record<string, unknown>;
    const childNames = Object.keys(child);
    if (childNames.length > 0) {
      stack.push({
        node: child,
        prefix: frame.prefix + (last ? "    " : "│   "),
        names: childNames.sort(compareCodeUnits),
        index: 0,
      });
    }
  }
  return lines;
}
