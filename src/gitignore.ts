import { readFileSync, existsSync, lstatSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { displayPathBytes, quotedComponentBytes } from "./rawpath.js";

/**
 * One ignore pattern: text from the CLI or config, or the raw bytes of a line
 * from an ignore file. A `.gitignore` may hold any byte a file name can, and
 * git matches it byte for byte, so a line that is not valid UTF-8 must not be
 * decoded: a lossy decode can never match the same raw name again.
 */
export type IgnorePattern = string | Buffer;

export interface IgnoreSegment {
  globstar: boolean;
  /** A globstar that must consume at least one path component (`**\/`). */
  minOne?: boolean;
  match: (part: string) => boolean;
}

export interface IgnoreRule {
  negated: boolean;
  directoryOnly: boolean;
  pattern: string;
  segments: IgnoreSegment[];
  /**
   * Extra segment lists that match the same rule. Git strips the pattern's
   * literal prefix before calling wildmatch, so a `**\/` right after that
   * prefix can match zero characters in the middle of a component; the merged
   * form of that case cannot be expressed as one aligned segment list.
   */
  alternatives?: IgnoreSegment[][];
  /**
   * Path from the directory that declared the rule down to the packed root.
   * A rule above the packed root is matched against `prefix/relPath`, exactly
   * as git evaluates it from the repository root. Absent for rules at or
   * below the packed root.
   */
  prefix?: string;
}

const DEFAULT_IGNORES = [
  "node_modules/",
  ".git/",
  "dist/",
  "build/",
  "coverage/",
  ".next/",
  ".nuxt/",
  ".venv/",
  "venv/",
  "__pycache__/",
  "*.pyc",
  ".DS_Store",
  "*.min.js",
  "*.map",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "poetry.lock",
  "composer.lock",
  "go.sum",
];

/**
 * Secret-bearing names that used to live in the noise list. They stay in the
 * walker's defaults for backwards compatibility, but the packing surfaces
 * (pack, stats, secrets) enforce the hard denylist in `secret-files.ts` no
 * matter what `defaultIgnores`, include, or ignore say.
 */
const DEFAULT_SECRET_IGNORES = [
  ".env",
  ".env.*",
  "!.env.example",
  "!.env.sample",
  "!.env.template",
];

/**
 * A pattern longer than this is ignored. Matching itself is linear, so this is
 * only a sanity bound on memory and per-file work, not a backtracking defence.
 */
const MAX_PATTERN_LENGTH = 4096;

const GLOBSTAR: IgnoreSegment = { globstar: true, match: () => false };

export function loadIgnoreRules(
  root: string,
  options: { defaults?: boolean } = {},
): IgnoreRule[] {
  // `--no-default-ignores` disables only this built-in list: the project's
  // .gitignore files and --ignore still apply.
  const lines: IgnorePattern[] =
    options.defaults === false ? [] : [...DEFAULT_IGNORES, ...DEFAULT_SECRET_IGNORES];
  const gitignore = join(root, ".gitignore");
  if (isRegularFile(gitignore)) {
    // A loop, not push(...lines): a generated ignore file can hold more lines
    // than the engine accepts as call arguments.
    for (const line of readLines(gitignore)) lines.push(line);
  }
  return compileLines(lines, "");
}

/**
 * Compile extra ignore globs on their own (e.g. `--ignore`). The caller can
 * evaluate them after the per-directory rules so they keep the last word.
 */
export function compileIgnorePatterns(patterns: IgnorePattern[]): IgnoreRule[] {
  return compileLines(patterns, "");
}

/**
 * Whitelist counterpart of [isIgnored]: nothing is included by default, the
 * last matching rule decides, and a negated rule excludes the path again.
 * This is what `--include` uses, so `src/**` + `!src/vendor/**` works.
 */
export function isIncluded(relPath: string, rules: IgnoreRule[]): boolean {
  const normalized = relPath.split(sep).join("/");
  let included = false;
  for (const rule of rules) {
    if (matchesRule(rule, normalized, false, true)) included = !rule.negated;
  }
  return included;
}

export function loadNestedIgnore(absDir: string | Buffer, relDir: string): IgnoreRule[] {
  const file =
    typeof absDir === "string"
      ? join(absDir, ".gitignore")
      : Buffer.concat([absDir, Buffer.from(`${sep}.gitignore`)]);
  if (!isRegularFile(file)) return [];
  // Only the platform separator is normalized: a backslash may be a real
  // filename character on POSIX (and part of a quoted invalid name), so it is
  // not a separator there.
  const prefix = relDir === "." || relDir === "" ? "" : relDir.split(sep).join("/");
  return compileLines(readLines(file), prefix);
}

/** The built-in noise list on its own, so callers can place it below repo rules. */
export function defaultIgnoreRules(includeSecretDefaults = true): IgnoreRule[] {
  return compileLines(
    [...DEFAULT_IGNORES, ...(includeSecretDefaults ? DEFAULT_SECRET_IGNORES : [])],
    "",
  );
}

export interface AncestorIgnores {
  /** Rules in git's evaluation order, ready to match paths relative to the packed root. */
  rules: IgnoreRule[];
  /**
   * True when a directory between the repository root and the packed root is
   * itself ignored: git prunes the walk there, so nothing below it can be
   * packed, whatever a deeper `.gitignore` says.
   */
  excluded: boolean;
}

/**
 * Ignore rules that git applies from outside the packed root: `.git/info/exclude`
 * and the `.gitignore` files of every ancestor between the repository root and
 * the root itself. Packing the repository root returns none of the .gitignore
 * chain, but still honours `info/exclude`, exactly like git.
 *
 * Each returned rule carries a `prefix` (the path from its directory down to
 * the packed root), so it is matched against `prefix/relPath`. That keeps
 * anchored patterns anchored where git anchors them.
 *
 * The chain is walked top-down and stops at the first ignored directory: git
 * never descends into it, so its `.gitignore` is never read and cannot
 * re-include anything below it.
 */
export function loadAncestorIgnoreRules(root: string): AncestorIgnores {
  const start = resolve(root);
  const repository = findRepository(start);
  if (!repository) return { rules: [], excluded: false };
  const { repoRoot, gitDir } = repository;

  // Groups of rules in the order git reads them: info/exclude first, then the
  // .gitignore of each directory on the way down (a deeper file overrides).
  const groups: Array<{ dir: string; rules: IgnoreRule[] }> = [];
  const exclude = join(commonDir(gitDir), "info", "exclude");
  // info/exclude is not part of the working tree, and git follows a symlink
  // there (a .gitignore is opened with O_NOFOLLOW), so it keeps existsSync.
  if (existsSync(exclude)) {
    groups.push({ dir: repoRoot, rules: compileLines(readLines(exclude), "") });
  }

  // The chain from the repository root down to the packed root, inclusive.
  const chain: string[] = [];
  for (let dir = start; ; dir = dirname(dir)) {
    chain.unshift(dir);
    if (dir === repoRoot || dirname(dir) === dir) break;
  }

  for (let index = 0; index + 1 < chain.length; index += 1) {
    const file = join(chain[index], ".gitignore");
    if (isRegularFile(file)) {
      groups.push({ dir: chain[index], rules: compileLines(readLines(file), "") });
    }
    // The packed root's own .gitignore is not consulted: git reads it only
    // after descending into the directory.
    if (isExcludedFromRepository(chain[index + 1], groups)) {
      return { rules: [], excluded: true };
    }
  }

  return {
    rules: groups.flatMap((group) => withPrefix(group.rules, relative(group.dir, start))),
    excluded: false,
  };
}

/**
 * Is `target` ignored by the rules loaded so far? Every rule is evaluated
 * against the path relative to the directory that declared it, exactly like
 * git from the repository root. `target` is always a directory here, so a
 * negated rule matching a leading directory counts too.
 */
function isExcludedFromRepository(
  target: string,
  groups: Array<{ dir: string; rules: IgnoreRule[] }>,
): boolean {
  let excluded = false;
  for (const group of groups) {
    const rel = relative(group.dir, target).split(sep).join("/");
    for (const rule of group.rules) {
      if (matchesRule(rule, rel, true, true, true)) excluded = !rule.negated;
    }
  }
  return excluded;
}

function withPrefix(rules: IgnoreRule[], prefix: string): IgnoreRule[] {
  if (!prefix) return rules;
  const normalized = prefix.split(sep).join("/");
  return rules.map((rule) => ({ ...rule, prefix: normalized }));
}

/** Nearest ancestor (or `start` itself) that contains a `.git` entry. */
function findRepository(start: string): { repoRoot: string; gitDir: string } | null {
  for (let dir = start; ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    let stat;
    try {
      stat = statSync(dotGit);
    } catch {
      stat = undefined;
    }
    if (stat?.isDirectory()) return { repoRoot: dir, gitDir: dotGit };
    if (stat?.isFile()) {
      // Worktrees and submodules use a file: "gitdir: <path>".
      try {
        const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
        if (match) return { repoRoot: dir, gitDir: resolve(dir, match[1]) };
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
  }
}

/** A worktree's gitdir points at a common dir that holds the shared info/ files. */
function commonDir(gitDir: string): string {
  const file = join(gitDir, "commondir");
  if (!existsSync(file)) return gitDir;
  try {
    const text = readFileSync(file, "utf8").trim();
    return text ? resolve(gitDir, text) : gitDir;
  } catch {
    return gitDir;
  }
}

/**
 * True when `file` is a regular file, checked without following a symlink.
 * Git opens an in-tree `.gitignore` with O_NOFOLLOW, so a link - even one that
 * points at a file inside the tree - contributes no rules: a checked-out
 * repository must not steer the pack with a file outside it. A FIFO or device
 * is skipped as well (git would block reading it); a hard link is a regular
 * file and is read, exactly like git.
 */
function isRegularFile(file: string | Buffer): boolean {
  try {
    return lstatSync(file).isFile();
  } catch {
    return false;
  }
}

function readLines(file: string | Buffer): Buffer[] {
  let data: Buffer;
  try {
    // Raw bytes, never a decoded string: git matches an ignore pattern against
    // the file name byte for byte, and a pattern line may itself hold bytes
    // that are not valid UTF-8 (a Latin-1 encoded name, for example).
    data = readFileSync(file);
  } catch {
    // A .gitignore that is a directory, unreadable, or removed between the
    // existsSync check and the read contributes no rules instead of failing
    // the whole pack.
    return [];
  }
  return splitIgnoreLinesBytes(data);
}

/**
 * Lines of an ignore file, split exactly like git: on LF only, with exactly
 * one trailing CR removed from each line, and a leading UTF-8 BOM dropped. A
 * CR in the middle of a line, or two of them at the end, stay part of the
 * pattern, which is what git does too. Lines stay raw bytes: see
 * [IgnorePattern].
 */
export function splitIgnoreLinesBytes(text: Buffer): Buffer[] {
  const start = text.length >= 3 && text[0] === 0xef && text[1] === 0xbb && text[2] === 0xbf ? 3 : 0;
  const lines: Buffer[] = [];
  let from = start;
  for (let i = start; i <= text.length; i += 1) {
    if (i === text.length || text[i] === 0x0a) {
      const end = i > from && text[i - 1] === 0x0d ? i - 1 : i;
      lines.push(text.subarray(from, end));
      from = i + 1;
    }
  }
  return lines;
}

function compileLines(lines: IgnorePattern[], base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of lines) {
    const rule = compileRule(line, base);
    if (rule) rules.push(rule);
  }
  return rules;
}

const UTF8 = new TextEncoder();

/**
 * git matches ignore patterns against the raw bytes of a path, not against
 * decoded characters: `?` and `[...]` consume one byte, so a multi-byte
 * UTF-8 character needs several of them. Working on the encoded bytes keeps
 * ctxpack's decisions identical to git for non-ASCII names as well.
 */
function utf8Bytes(text: string): number[] {
  return Array.from(UTF8.encode(text));
}

/**
 * Encoded path components, memoized: a walk matches the same few names (`d`,
 * `src`, `node_modules`) against every rule and every path depth, so encoding
 * them once turns a quadratic number of allocations into a handful. The cache
 * is bounded; clearing it only costs a re-encode.
 */
const BYTE_CACHE_MAX = 4096;
const BYTE_CACHE = new Map<string, Uint8Array>();

function partBytes(part: string): Uint8Array {
  let bytes = BYTE_CACHE.get(part);
  if (bytes === undefined) {
    // A component that can only be a quoted invalid UTF-8 name is matched on
    // its raw bytes, exactly as git stores them; everything else is text.
    bytes = quotedComponentBytes(part) ?? UTF8.encode(part);
    if (BYTE_CACHE.size >= BYTE_CACHE_MAX) BYTE_CACHE.clear();
    BYTE_CACHE.set(part, bytes);
  }
  return bytes;
}

function compileRule(rawLine: IgnorePattern, base: string): IgnoreRule | null {
  let line = stripTrailingSpaces(patternBytes(rawLine));
  if (line.length === 0 || line.length > MAX_PATTERN_LENGTH) return null;
  // Only a leading # starts a comment; \# is a literal hash.
  if (line[0] === 0x23) return null;

  let negated = false;
  if (line[0] === 0x21) {
    negated = true;
    line = line.slice(1);
    if (line.length === 0) return null;
  }

  let directoryOnly = false;
  if (endsWithUnescapedSlash(line)) {
    directoryOnly = true;
    line = line.slice(0, -1);
    if (line.length === 0) return null;
  }

  let anchored = false;
  if (line[0] === 0x2f) {
    anchored = true;
    line = line.slice(1);
    if (line.length === 0) return null;
  }

  // Git decides anchoring with a plain "does the pattern contain a slash"
  // check, even when that slash sits inside a bracket expression.
  if (line.includes(0x2f)) anchored = true;

  // Split on unescaped slashes outside bracket expressions. A backslash
  // escapes the next character so \! / \# / \* stay literal, while \/ behaves
  // like a separator (a path component can never contain a slash). A slash
  // inside `[...]` is a class member, not a separator: `[a/b].txt` matches
  // `a.txt`, exactly like git's wildmatch.
  const rawSegments = splitPatternSegments(line);

  const baseSegments = base
    ? base
        .split("/")
        .filter(Boolean)
        .map(literalSegment)
    : [];
  const compileRaw = (raw: Array<{ text: number[]; escapedBefore: boolean }>): IgnoreSegment[] =>
    raw.map((segment, index) => {
      // `**\/` is not the zero-directory globstar `**/`: the escaped separator
      // still has to match a real slash, so at least one component is consumed.
      const minOne = index + 1 < raw.length && raw[index + 1].escapedBefore;
      return compileSegment(segment.text, minOne);
    });
  const compiled = compileRaw(rawSegments);
  // An unanchored pattern behaves as if it were prefixed with `**/`: it may
  // match at any depth below the .gitignore that declared it.
  const withBase = (list: IgnoreSegment[]): IgnoreSegment[] =>
    anchored ? [...baseSegments, ...list] : [...baseSegments, GLOBSTAR, ...list];
  const segments = withBase(compiled);
  const zeroDir = zeroDirAlternative(rawSegments);
  const alternatives = zeroDir === undefined ? undefined : [withBase(compileRaw(zeroDir))];

  return {
    negated,
    directoryOnly,
    pattern: patternDisplay(rawLine),
    segments,
    ...(alternatives === undefined ? {} : { alternatives }),
  };
}

/**
 * Git matches a pattern that contains a slash through `match_pathname()`,
 * which strips the pattern's literal prefix (`simple_length()`: the bytes
 * before the first glob-special character) from both the pattern and the
 * path, then calls `wildmatch()` on what is left. When the remainder starts
 * with a run of two or more asterisks and a slash, wildmatch's zero-directory
 * shortcut applies, so that `**\/` may match nothing even in the middle of a
 * path component: `foo**\/bar` ignores `foobar`, not only `foo/bar`.
 *
 * The segment matcher aligns each segment with a whole component, so the
 * zero-directory form is expressed as a second segment list in which the
 * literal prefix and the following segment are merged: `foo**\/bar` also
 * matches the segment `foobar`. The normal form stays, because it covers the
 * component-aligned cases (`foo/x/bar`).
 *
 * Returns undefined when the pattern has no literal prefix before the stars
 * (a plain `**\/` segment already matches zero components), when the stars are
 * not a complete run right before a separator, or when the separator is
 * escaped (`**\/` still matches one real slash).
 */
function zeroDirAlternative(
  raw: Array<{ text: number[]; escapedBefore: boolean }>,
): Array<{ text: number[]; escapedBefore: boolean }> | undefined {
  let index = 0;
  while (index < raw.length && raw[index].text.every((byte) => !isGlobSpecial(byte))) {
    index += 1;
  }
  if (index >= raw.length || index + 1 >= raw.length) return undefined;
  if (raw[index + 1].escapedBefore) return undefined;
  const segment = raw[index].text;
  let at = 0;
  while (at < segment.length && !isGlobSpecial(segment[at])) at += 1;
  let stars = at;
  while (stars < segment.length && segment[stars] === 0x2a) stars += 1;
  // `at === 0` is a pure globstar segment, which already matches zero or more
  // components; a single star is not a globstar; bytes after the run mean the
  // stars are not directly followed by the separator.
  if (at === 0 || stars - at < 2 || stars !== segment.length) return undefined;
  const merged = {
    text: [...segment.slice(0, at), ...raw[index + 1].text],
    escapedBefore: false,
  };
  return [...raw.slice(0, index), merged, ...raw.slice(index + 2)];
}

function isGlobSpecial(byte: number): boolean {
  return byte === 0x2a || byte === 0x3f || byte === 0x5b || byte === 0x5c;
}

/**
 * The bytes a pattern is matched as: a string from the CLI or config is UTF-8
 * encoded, an ignore-file line is already the exact bytes git matches.
 */
function patternBytes(line: IgnorePattern): number[] {
  return typeof line === "string" ? utf8Bytes(line) : Array.from(line);
}

/** A pattern for a diagnostic message: raw bytes in the path display form. */
function patternDisplay(line: IgnorePattern): string {
  return typeof line === "string" ? line : displayPathBytes(line);
}

function literalSegment(part: string): IgnoreSegment {
  return { globstar: false, match: (candidate) => candidate === part };
}

/**
 * Split a pattern on slashes that act as separators. A backslash escapes the
 * next character, but `\/` is still a separator: git's wildmatch matches it as
 * a literal slash and no path component can contain one. `escapedBefore`
 * records that the separator before a segment was escaped, which matters for
 * globstar semantics (`**\/` cannot match zero components). A slash inside a
 * bracket expression is a class member (`[a/b].txt` matches `a.txt`), so a
 * bracket is copied whole and never split. A malformed bracket expression makes
 * the whole pattern unmatchable, so the rest of the line is kept in one piece.
 */
function splitPatternSegments(line: number[]): Array<{ text: number[]; escapedBefore: boolean }> {
  const segments: Array<{ text: number[]; escapedBefore: boolean }> = [];
  let current: number[] = [];
  let escapedBefore = false;
  const push = (escaped: boolean): void => {
    segments.push({ text: current, escapedBefore });
    current = [];
    escapedBefore = escaped;
  };
  for (let i = 0; i < line.length; i += 1) {
    const byte = line[i];
    if (byte === 0x5c && i + 1 < line.length) {
      if (line[i + 1] === 0x2f) {
        push(true);
      } else {
        current.push(byte, line[i + 1]);
      }
      i += 1;
      continue;
    }
    if (byte === 0x5b) {
      const parsed = scanClass(line, i);
      if (!parsed) {
        current.push(...line.slice(i));
        break;
      }
      current.push(...line.slice(i, parsed.next));
      i = parsed.next - 1;
      continue;
    }
    if (byte === 0x2f) {
      push(false);
      continue;
    }
    current.push(byte);
  }
  segments.push({ text: current, escapedBefore });
  return segments;
}

function compileSegment(raw: number[], minOne = false): IgnoreSegment {
  // A whole segment of two or more asterisks is a globstar, `***` included:
  // git's wildmatch treats any such run like `**`, even though its docs only
  // call out `**`. Inside a segment (`a**b`) the asterisks collapse to a
  // regular `*` that cannot cross `/`.
  if (raw.length >= 2 && raw.every((byte) => byte === 0x2a)) {
    return minOne ? { ...GLOBSTAR, minOne: true } : GLOBSTAR;
  }
  const tokens = tokenize(raw);
  // git's wildmatch reports a malformed bracket expression (an unterminated
  // class, an unknown POSIX class) and the whole pattern then matches nothing.
  if (tokens === null) return { globstar: false, match: () => false };
  return { globstar: false, match: (part) => matchTokens(tokens, partBytes(part)) };
}

/**
 * Trailing spaces are ignored unless escaped with a backslash, matching git.
 */
function stripTrailingSpaces(line: number[]): number[] {
  let end = line.length;
  while (end > 0 && line[end - 1] === 0x20) {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === 0x5c; i -= 1) backslashes += 1;
    if (backslashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

function endsWithUnescapedSlash(line: number[]): boolean {
  if (line[line.length - 1] !== 0x2f) return false;
  let backslashes = 0;
  for (let i = line.length - 2; i >= 0 && line[i] === 0x5c; i -= 1) backslashes += 1;
  return backslashes % 2 === 0;
}

type GlobToken =
  | { kind: "literal"; byte: number }
  | { kind: "star" }
  | { kind: "question" }
  | { kind: "class"; body: number[] };

// POSIX classes git's wildmatch accepts inside [...]. Ranges are ASCII: the
// common case in ignore files, and stable across locales.
const POSIX_CLASSES: Record<string, Array<[number, number]>> = {
  alnum: [[48, 57], [65, 90], [97, 122]],
  alpha: [[65, 90], [97, 122]],
  blank: [[9, 9], [32, 32]],
  cntrl: [[0, 31], [127, 127]],
  digit: [[48, 57]],
  graph: [[33, 126]],
  lower: [[97, 122]],
  print: [[32, 126]],
  punct: [[33, 47], [58, 64], [91, 96], [123, 126]],
  space: [[9, 13], [32, 32]],
  upper: [[65, 90]],
  xdigit: [[48, 57], [65, 70], [97, 102]],
};

/**
 * Tokens for one path component, or null when git's wildmatch would abort the
 * pattern: a dangling escape or an unterminated bracket expression. git aborts
 * the whole match in those cases, so the pattern never matches anything (it is
 * not retried as a literal).
 */
function tokenize(pattern: number[]): GlobToken[] | null {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < pattern.length; ) {
    const byte = pattern[i];
    if (byte === 0x5c) {
      // A trailing escape has nothing to escape; git aborts the pattern.
      if (i + 1 >= pattern.length) return null;
      tokens.push({ kind: "literal", byte: pattern[i + 1] });
      i += 2;
      continue;
    }
    if (byte === 0x2a) {
      while (pattern[i] === 0x2a) i += 1;
      tokens.push({ kind: "star" });
      continue;
    }
    if (byte === 0x3f) {
      tokens.push({ kind: "question" });
      i += 1;
      continue;
    }
    if (byte === 0x5b) {
      const parsed = scanClass(pattern, i);
      if (!parsed) return null;
      tokens.push({ kind: "class", body: parsed.body });
      i = parsed.next;
      continue;
    }
    tokens.push({ kind: "literal", byte });
    i += 1;
  }
  return tokens;
}

/**
 * Scan a bracket expression starting at `start` (which holds `[`) exactly like
 * git's wildmatch: escapes, ranges, and `[:name:]` classes consume bytes in a
 * single pass, and the expression ends at the first `]` the loop reaches. The
 * returned body keeps the closing `]`, so [classMatches] can run the same loop
 * for membership. Returns null where git aborts the whole pattern: an
 * unterminated bracket expression or a dangling escape.
 */
function scanClass(pattern: number[], start: number): { body: number[]; next: number } | null {
  let p = start;
  let pCh = pattern[++p];
  if (pCh === undefined) return null;
  if (pCh === 0x21 || pCh === 0x5e) pCh = pattern[++p];
  let prevCh = 0;
  do {
    if (pCh === undefined) return null;
    if (pCh === 0x5c) {
      pCh = pattern[++p];
      if (pCh === undefined) return null;
    } else if (pCh === 0x2d && prevCh !== 0 && pattern[p + 1] !== undefined && pattern[p + 1] !== 0x5d) {
      pCh = pattern[++p];
      if (pCh === 0x5c) {
        pCh = pattern[++p];
        if (pCh === undefined) return null;
      }
      pCh = 0;
    } else if (pCh === 0x5b && pattern[p + 1] === 0x3a) {
      p += 2;
      const s = p;
      while (pattern[p] !== undefined && pattern[p] !== 0x5d) p += 1;
      if (pattern[p] === undefined) return null;
      // Without the closing ":" this was not a class: git rewinds and treats
      // the "[" as a literal member of the surrounding expression.
      if (p - s - 1 < 0 || pattern[p - 1] !== 0x3a) {
        p = s - 2;
        pCh = 0x5b;
        prevCh = pCh;
        pCh = pattern[++p];
        if (pCh === 0x5d) break;
        continue;
      }
      pCh = 0;
    }
    prevCh = pCh;
    pCh = pattern[++p];
  } while (pCh !== 0x5d);
  return { body: pattern.slice(start + 1, p + 1), next: p + 1 };
}

/**
 * Wildcard match for a single path component. Dynamic programming over
 * (token, character) keeps it polynomial and free of backtracking blow-ups.
 */
function matchTokens(tokens: GlobToken[], part: Uint8Array): boolean {
  let previous = new Array<boolean>(part.length + 1).fill(false);
  previous[0] = true;
  for (const token of tokens) {
    const next = new Array<boolean>(part.length + 1).fill(false);
    if (token.kind === "star") {
      next[0] = previous[0];
      for (let j = 1; j <= part.length; j += 1) {
        next[j] = previous[j] || next[j - 1];
      }
    } else {
      for (let j = 0; j < part.length; j += 1) {
        if (!previous[j]) continue;
        const code = part[j];
        if (token.kind === "class") {
          const verdict = classMatches(token.body, code);
          if (verdict === "abort") return false;
          if (verdict === "match") next[j + 1] = true;
          continue;
        }
        const matches =
          token.kind === "question" ? true : part[j] === token.byte;
        if (matches) next[j + 1] = true;
      }
    }
    previous = next;
    if (!previous.includes(true)) return false;
  }
  return previous[part.length];
}

/**
 * Membership of one byte in a bracket expression, transcribed from git's
 * wildmatch: `prev_ch` is the previously seen member, a `-` after a member
 * consumes the range end (which is then not a member on its own), a reversed
 * range matches nothing, and a `[` that does not open a valid `[:name:]`
 * falls back to being a literal member. An unknown POSIX class aborts the
 * whole pattern, exactly like git.
 */
function classMatches(body: number[], code: number): "match" | "nomatch" | "abort" {
  let p = 0;
  let pCh = body[p];
  const negated = pCh === 0x21 || pCh === 0x5e;
  if (negated) pCh = body[++p];
  let prevCh = 0;
  let matched = false;
  do {
    if (pCh === undefined) return "abort";
    if (pCh === 0x5c) {
      pCh = body[++p];
      if (pCh === undefined) return "abort";
      if (code === pCh) matched = true;
    } else if (pCh === 0x2d && prevCh !== 0 && body[p + 1] !== undefined && body[p + 1] !== 0x5d) {
      pCh = body[++p];
      if (pCh === 0x5c) {
        pCh = body[++p];
        if (pCh === undefined) return "abort";
      }
      if (code <= pCh && code >= prevCh) matched = true;
      pCh = 0;
    } else if (pCh === 0x5b && body[p + 1] === 0x3a) {
      p += 2;
      const s = p;
      while (body[p] !== undefined && body[p] !== 0x5d) p += 1;
      if (body[p] === undefined) return "abort";
      if (p - s - 1 < 0 || body[p - 1] !== 0x3a) {
        p = s - 2;
        pCh = 0x5b;
        if (code === pCh) matched = true;
        prevCh = pCh;
        pCh = body[++p];
        if (pCh === 0x5d) break;
        continue;
      }
      const name = String.fromCharCode(...body.slice(s, p - 1));
      // Own keys only: a name like "constructor" or "__proto__" must be an
      // unknown class (git aborts), not an inherited Object.prototype member.
      const ranges = Object.hasOwn(POSIX_CLASSES, name) ? POSIX_CLASSES[name] : undefined;
      if (!ranges) return "abort";
      if (ranges.some(([low, high]) => code >= low && code <= high)) matched = true;
      pCh = 0;
    } else if (code === pCh) {
      matched = true;
    }
    prevCh = pCh;
    pCh = body[++p];
  } while (pCh !== 0x5d);
  return matched !== negated ? "match" : "nomatch";
}

/**
 * Match a rule against a path. A rule may match an ancestor prefix of the
 * path (its descendants are ignored too), so the remainder is allowed. A
 * directory-only rule must match a directory, not the final file name.
 *
 * `allowPrefix` is the difference between a one-shot matcher and a walker:
 * `isIgnored` answers "do these rules cover this path?" and lets a positive
 * rule cover descendants. The walker already prunes a matched directory, so
 * it needs the strict form: a rule must match the path itself, otherwise a
 * negation under a traversed directory could never apply.
 */
function matchesRule(
  rule: IgnoreRule,
  relPath: string,
  isDir: boolean,
  allowPrefix: boolean,
  matchNegatedPrefix = false,
): boolean {
  const fullPath = rule.prefix ? `${rule.prefix}/${relPath}` : relPath;
  const parts = fullPath.split("/").filter(Boolean);
  if (matchSegments(rule.segments, rule, parts, isDir, allowPrefix, matchNegatedPrefix)) {
    return true;
  }
  for (const alternative of rule.alternatives ?? []) {
    if (matchSegments(alternative, rule, parts, isDir, allowPrefix, matchNegatedPrefix)) {
      return true;
    }
  }
  return false;
}

/** [matchesRule] for one segment list: the rule's own or a zero-directory alternative. */
function matchSegments(
  segments: IgnoreSegment[],
  rule: IgnoreRule,
  parts: string[],
  isDir: boolean,
  allowPrefix: boolean,
  matchNegatedPrefix: boolean,
): boolean {
  const lastIsGlobstar =
    segments.length > 0 && segments[segments.length - 1].globstar;
  // A trailing /** is handled after the fixed segments: it must consume at
  // least one component and never matches the directory itself.
  const count = lastIsGlobstar ? segments.length - 1 : segments.length;
  let reachable = new Array<boolean>(parts.length + 1).fill(false);
  reachable[0] = true;

  for (let index = 0; index < count; index += 1) {
    const segment = segments[index];
    const next = new Array<boolean>(parts.length + 1).fill(false);
    if (segment.globstar) {
      let any = false;
      for (let k = 0; k <= parts.length; k += 1) {
        // minOne: next[k] only from reachable[j] with j < k, so the globstar
        // consumes at least one component.
        next[k] = segment.minOne ? any : any || reachable[k];
        if (reachable[k]) any = true;
      }
    } else {
      for (let k = 0; k < parts.length; k += 1) {
        if (reachable[k] && segment.match(parts[k])) next[k + 1] = true;
      }
    }
    reachable = next;
    if (!reachable.includes(true)) return false;
  }

  if (lastIsGlobstar) {
    // A trailing /** is matched separately: the globstar may consume zero
    // components, but a directory-only rule (`a/**/`, `**/`) needs at least
    // one, and the match must end on a directory: `a/**/` ignores `a/b/` but
    // not `a` or the file `a/b.txt`.
    let earliest = -1;
    for (let k = 0; k <= parts.length; k += 1) {
      if (reachable[k]) {
        earliest = k;
        break;
      }
    }
    for (let k = earliest; earliest !== -1 && k <= parts.length; k += 1) {
      if (k < parts.length) {
        // A directory-only rule never matches inside a file path in the
        // walker's strict mode: `!**/` must not re-include the file `a/b/c`.
        // The end-of-path check below still matches real directories.
        if (
          !rule.directoryOnly ||
          (k > earliest && (allowPrefix || isDir))
        ) {
          return true;
        }
        continue;
      }
      if (rule.directoryOnly) {
        if (k > earliest && isDir) return true;
        continue;
      }
      // A trailing /** matches everything *inside* the directory, not the
      // directory itself: `git check-ignore abc` is a miss for `abc/**`.
      // `abc/f.txt` still matches because the globstar consumes a component.
    }
    return false;
  }

  for (let k = 0; k <= parts.length; k += 1) {
    if (!reachable[k]) continue;
    if (!allowPrefix) {
      if (k === parts.length && !(rule.directoryOnly && !isDir)) return true;
      continue;
    }
    // A positive rule also covers everything below a matched ancestor, which
    // is how git prunes an ignored directory. A negation only unignores the
    // exact path: git does not re-include children of a directory that a
    // negation matched (`*.log` still hides `logs/app.log` under `!logs/`).
    // The ancestor-chain check sets matchNegatedPrefix: it only tests
    // directories, and git lets a negation that matches a leading directory
    // apply to them (`foo/` followed by `!foo/` keeps `foo/bar` reachable).
    if (rule.negated && !matchNegatedPrefix && k !== parts.length) continue;
    if (rule.directoryOnly && k === parts.length && !isDir) continue;
    return true;
  }
  return false;
}

export function isIgnored(relPath: string, rules: IgnoreRule[], isDir: boolean): boolean {
  const normalized = relPath.split(sep).join("/");
  let ignored = false;
  for (const rule of rules) {
    if (matchesRule(rule, normalized, isDir, true)) ignored = !rule.negated;
  }
  return ignored;
}

/**
 * The positive rule that finally excludes a path, or null when the last match
 * is a negation (or nothing matched). This is [isExcluded] plus the reason,
 * for diagnostics: the walker reports the pattern it skipped.
 */
export function exclusionRule(
  relPath: string,
  rules: IgnoreRule[],
  isDir: boolean,
): IgnoreRule | null {
  const normalized = relPath.split(sep).join("/");
  let matched: IgnoreRule | null = null;
  for (const rule of rules) {
    if (matchesRule(rule, normalized, isDir, false)) matched = rule;
  }
  return matched !== null && !matched.negated ? matched : null;
}

/**
 * Traversal-faithful ignore check used by the walker. Each path is judged on
 * its own segments; an ancestor directory was already skipped when a rule
 * matched it, so a positive rule must not exclude descendants a second time.
 */
export function isExcluded(relPath: string, rules: IgnoreRule[], isDir: boolean): boolean {
  return exclusionRule(relPath, rules, isDir) !== null;
}

export function toRelative(root: string, abs: string): string {
  const rel = relative(root, abs);
  return rel === "" ? "." : rel.split(sep).join("/");
}
