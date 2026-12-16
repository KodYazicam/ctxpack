import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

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
  const lines: string[] =
    options.defaults === false ? [] : [...DEFAULT_IGNORES, ...DEFAULT_SECRET_IGNORES];
  const gitignore = join(root, ".gitignore");
  if (existsSync(gitignore)) {
    lines.push(...readLines(gitignore));
  }
  return compileLines(lines, "");
}

/**
 * Compile extra ignore globs on their own (e.g. `--ignore`). The caller can
 * evaluate them after the per-directory rules so they keep the last word.
 */
export function compileIgnorePatterns(patterns: string[]): IgnoreRule[] {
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

export function loadNestedIgnore(absDir: string, relDir: string): IgnoreRule[] {
  const file = join(absDir, ".gitignore");
  if (!existsSync(file)) return [];
  const prefix = relDir === "." || relDir === "" ? "" : relDir.replace(/\\/g, "/");
  return compileLines(readLines(file), prefix);
}

/** The built-in noise list on its own, so callers can place it below repo rules. */
export function defaultIgnoreRules(includeSecretDefaults = true): IgnoreRule[] {
  return compileLines(
    [...DEFAULT_IGNORES, ...(includeSecretDefaults ? DEFAULT_SECRET_IGNORES : [])],
    "",
  );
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
 */
export function loadAncestorIgnoreRules(root: string): IgnoreRule[] {
  const start = resolve(root);
  const repository = findRepository(start);
  if (!repository) return [];
  const { repoRoot, gitDir } = repository;
  const rules: IgnoreRule[] = [];

  // git applies info/exclude below every .gitignore, so it comes first.
  const exclude = join(commonDir(gitDir), "info", "exclude");
  if (existsSync(exclude)) {
    rules.push(...withPrefix(compileLines(readLines(exclude), ""), relative(repoRoot, start)));
  }

  // Shallower .gitignore files first: a deeper file overrides them.
  if (start !== repoRoot) {
    const chain: string[] = [];
    for (let dir = dirname(start); ; dir = dirname(dir)) {
      chain.unshift(dir);
      if (dir === repoRoot || dirname(dir) === dir) break;
    }
    for (const dir of chain) {
      const file = join(dir, ".gitignore");
      if (!existsSync(file)) continue;
      rules.push(...withPrefix(compileLines(readLines(file), ""), relative(dir, start)));
    }
  }
  return rules;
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

function readLines(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    // A .gitignore that is a directory, unreadable, or removed between the
    // existsSync check and the read contributes no rules instead of failing
    // the whole pack.
    return [];
  }
  return splitIgnoreLines(text);
}

/**
 * Lines of an ignore file, split like git: on LF only, with exactly one
 * trailing CR removed from each line. A CRLF file therefore behaves like an LF
 * one, and so does a final line that ends in CR without a newline. A CR in the
 * middle of a line, or two of them at the end, stay part of the pattern, which
 * is what git does too. A leading UTF-8 BOM is dropped.
 */
export function splitIgnoreLines(text: string): string[] {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function compileLines(lines: string[], base: string): IgnoreRule[] {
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
    bytes = UTF8.encode(part);
    if (BYTE_CACHE.size >= BYTE_CACHE_MAX) BYTE_CACHE.clear();
    BYTE_CACHE.set(part, bytes);
  }
  return bytes;
}

function compileRule(rawLine: string, base: string): IgnoreRule | null {
  let line = stripTrailingSpaces(rawLine);
  if (line === "" || line.length > MAX_PATTERN_LENGTH) return null;
  // Only a leading # starts a comment; \# is a literal hash.
  if (line.startsWith("#")) return null;

  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1);
    if (line === "") return null;
  }

  let directoryOnly = false;
  if (endsWithUnescapedSlash(line)) {
    directoryOnly = true;
    line = line.slice(0, -1);
    if (line === "") return null;
  }

  let anchored = false;
  if (line.startsWith("/")) {
    anchored = true;
    line = line.slice(1);
    if (line === "") return null;
  }

  // Git decides anchoring with a plain "does the pattern contain a slash"
  // check, even when that slash sits inside a bracket expression.
  if (line.includes("/")) anchored = true;

  // Split on unescaped slashes outside bracket expressions. A backslash
  // escapes the next character so \! / \# / \* stay literal, while \/ behaves
  // like a separator (a path component can never contain a slash). A slash
  // inside `[...]` is a class member, not a separator: `[a/b].txt` matches
  // `a.txt`, exactly like git's wildmatch.
  const rawSegments = splitPatternSegments(utf8Bytes(line));

  const baseSegments = base
    ? base
        .split("/")
        .filter(Boolean)
        .map(literalSegment)
    : [];
  const compiled = rawSegments.map((segment, index) => {
    // `**\/` is not the zero-directory globstar `**/`: the escaped separator
    // still has to match a real slash, so at least one component is consumed.
    const minOne = index + 1 < rawSegments.length && rawSegments[index + 1].escapedBefore;
    return compileSegment(segment.text, minOne);
  });
  // An unanchored pattern behaves as if it were prefixed with `**/`: it may
  // match at any depth below the .gitignore that declared it.
  const segments = anchored
    ? [...baseSegments, ...compiled]
    : [...baseSegments, GLOBSTAR, ...compiled];

  return { negated, directoryOnly, pattern: rawLine, segments };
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
      const parsed = parseClass(line, i);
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
function stripTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === "\\"; i -= 1) backslashes += 1;
    if (backslashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

function endsWithUnescapedSlash(line: string): boolean {
  if (!line.endsWith("/")) return false;
  let backslashes = 0;
  for (let i = line.length - 2; i >= 0 && line[i] === "\\"; i -= 1) backslashes += 1;
  return backslashes % 2 === 0;
}

type GlobToken =
  | { kind: "literal"; byte: number }
  | { kind: "star" }
  | { kind: "question" }
  | { kind: "class"; negated: boolean; ranges: Array<[number, number]> };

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
 * Tokens for one path component, or null when the pattern has a malformed
 * bracket expression. git's wildmatch aborts such a pattern, so it never
 * matches anything (it is not retried as a literal `[`).
 */
function tokenize(pattern: number[]): GlobToken[] | null {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < pattern.length; ) {
    const byte = pattern[i];
    if (byte === 0x5c) {
      tokens.push({ kind: "literal", byte: i + 1 < pattern.length ? pattern[i + 1] : 0x5c });
      i += i + 1 < pattern.length ? 2 : 1;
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
      const parsed = parseClass(pattern, i);
      if (!parsed) return null;
      tokens.push(parsed.token);
      i = parsed.next;
      continue;
    }
    tokens.push({ kind: "literal", byte });
    i += 1;
  }
  return tokens;
}

/**
 * Parse a bracket expression at `start`. Returns null when it is malformed:
 * no closing `]`, or a `[:name:]` POSIX class with no `:]` or an unknown name.
 * git's wildmatch aborts the match in those cases, and the caller turns that
 * into a segment that never matches.
 */
function parseClass(
  pattern: number[],
  start: number,
): { token: GlobToken & { kind: "class" }; next: number } | null {
  let i = start + 1;
  let negated = false;
  if (pattern[i] === 0x21 || pattern[i] === 0x5e) {
    negated = true;
    i += 1;
  }
  const ranges: Array<[number, number]> = [];
  let first = true;
  while (i < pattern.length) {
    if (pattern[i] === 0x5d && !first) {
      return {
        token: { kind: "class", negated, ranges },
        next: i + 1,
      };
    }
    let byte = pattern[i];
    i += 1;
    if (byte === 0x5c && i < pattern.length) {
      byte = pattern[i];
      i += 1;
    }
    // [[:alpha:]]: expand a POSIX class into ranges and keep the outer loop
    // looking at the final ']' that closes the bracket expression. A class
    // name git does not know is malformed, not a literal `[`.
    if (byte === 0x5b && pattern[i] === 0x3a) {
      const end = indexOfBytes(pattern, [0x3a, 0x5d], i + 1);
      const posix =
        end === -1 ? undefined : POSIX_CLASSES[String.fromCharCode(...pattern.slice(i + 1, end))];
      if (!posix) return null;
      ranges.push(...posix);
      i = end + 2;
      first = false;
      continue;
    }
    first = false;
    if (i < pattern.length && pattern[i] === 0x2d && i + 1 < pattern.length && pattern[i + 1] !== 0x5d) {
      let end = pattern[i + 1];
      i += 2;
      if (end === 0x5c && i < pattern.length) {
        end = pattern[i];
        i += 1;
      }
      ranges.push(byte <= end ? [byte, end] : [end, byte]);
    } else {
      ranges.push([byte, byte]);
    }
  }
  return null;
}

/** First offset of `needle` in `haystack` at or after `from`, or -1. */
function indexOfBytes(haystack: number[], needle: number[], from: number): number {
  for (let i = from; i + needle.length <= haystack.length; i += 1) {
    let found = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        found = false;
        break;
      }
    }
    if (found) return i;
  }
  return -1;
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
        const matches =
          token.kind === "question"
            ? true
            : token.kind === "literal"
              ? part[j] === token.byte
              : classMatches(token, code);
        if (matches) next[j + 1] = true;
      }
    }
    previous = next;
    if (!previous.includes(true)) return false;
  }
  return previous[part.length];
}

function classMatches(
  token: { negated: boolean; ranges: Array<[number, number]> },
  code: number,
): boolean {
  const inside = token.ranges.some(([low, high]) => code >= low && code <= high);
  return token.negated ? !inside : inside;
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
): boolean {
  const fullPath = rule.prefix ? `${rule.prefix}/${relPath}` : relPath;
  const parts = fullPath.split("/").filter(Boolean);
  const lastIsGlobstar =
    rule.segments.length > 0 && rule.segments[rule.segments.length - 1].globstar;
  // A trailing /** is handled after the fixed segments: it must consume at
  // least one component and never matches the directory itself.
  const count = lastIsGlobstar ? rule.segments.length - 1 : rule.segments.length;
  let reachable = new Array<boolean>(parts.length + 1).fill(false);
  reachable[0] = true;

  for (let index = 0; index < count; index += 1) {
    const segment = rule.segments[index];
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
    if (rule.negated && k !== parts.length) continue;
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
 * Traversal-faithful ignore check used by the walker. Each path is judged on
 * its own segments; an ancestor directory was already skipped when a rule
 * matched it, so a positive rule must not exclude descendants a second time.
 */
export function isExcluded(relPath: string, rules: IgnoreRule[], isDir: boolean): boolean {
  const normalized = relPath.split(sep).join("/");
  let excluded = false;
  for (const rule of rules) {
    if (matchesRule(rule, normalized, isDir, false)) excluded = !rule.negated;
  }
  return excluded;
}

export function toRelative(root: string, abs: string): string {
  const rel = relative(root, abs);
  return rel === "" ? "." : rel.split(sep).join("/");
}
