import { readFileSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";

export interface IgnoreSegment {
  globstar: boolean;
  match: (part: string) => boolean;
}

export interface IgnoreRule {
  negated: boolean;
  directoryOnly: boolean;
  pattern: string;
  segments: IgnoreSegment[];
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
  const lines: string[] = options.defaults === false ? [] : [...DEFAULT_IGNORES];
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
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.split(/\r?\n/);
}

function compileLines(lines: string[], base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of lines) {
    const rule = compileRule(line, base);
    if (rule) rules.push(rule);
  }
  return rules;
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

  // Split on unescaped slashes. A backslash escapes the next character so
  // \! / \# / \* stay literal, while \/ behaves like a separator (a path
  // component can never contain a slash).
  const rawSegments: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      if (line[i + 1] === "/") {
        rawSegments.push(current);
        current = "";
        anchored = true;
      } else {
        current += ch + line[i + 1];
      }
      i += 1;
      continue;
    }
    if (ch === "/") {
      rawSegments.push(current);
      current = "";
      anchored = true;
      continue;
    }
    current += ch;
  }
  rawSegments.push(current);

  const baseSegments = base
    ? base
        .split("/")
        .filter(Boolean)
        .map(literalSegment)
    : [];
  const compiled = rawSegments.map(compileSegment);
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

function compileSegment(raw: string): IgnoreSegment {
  // `**` is a globstar only when it is a whole path segment. Inside a
  // segment (`a**b`) consecutive asterisks collapse to a regular `*`.
  if (raw === "**") return GLOBSTAR;
  const tokens = tokenize(raw);
  return { globstar: false, match: (part) => matchTokens(tokens, part) };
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
  | { kind: "literal"; char: string }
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

function tokenize(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i];
    if (ch === "\\") {
      tokens.push({ kind: "literal", char: i + 1 < pattern.length ? pattern[i + 1] : "\\" });
      i += i + 1 < pattern.length ? 2 : 1;
      continue;
    }
    if (ch === "*") {
      while (pattern[i] === "*") i += 1;
      tokens.push({ kind: "star" });
      continue;
    }
    if (ch === "?") {
      tokens.push({ kind: "question" });
      i += 1;
      continue;
    }
    if (ch === "[") {
      const parsed = parseClass(pattern, i);
      if (parsed) {
        tokens.push(parsed.token);
        i = parsed.next;
        continue;
      }
    }
    tokens.push({ kind: "literal", char: ch });
    i += 1;
  }
  return tokens;
}

function parseClass(
  pattern: string,
  start: number,
): { token: GlobToken & { kind: "class" }; next: number } | null {
  let i = start + 1;
  let negated = false;
  if (pattern[i] === "!" || pattern[i] === "^") {
    negated = true;
    i += 1;
  }
  const ranges: Array<[number, number]> = [];
  let first = true;
  while (i < pattern.length) {
    if (pattern[i] === "]" && !first) {
      return {
        token: { kind: "class", negated, ranges },
        next: i + 1,
      };
    }
    let ch = pattern[i];
    i += 1;
    if (ch === "\\" && i < pattern.length) {
      ch = pattern[i];
      i += 1;
    }
    // [[:alpha:]]: expand a POSIX class into ranges and keep the outer loop
    // looking at the final ']' that closes the bracket expression.
    if (ch === "[" && pattern[i] === ":") {
      const end = pattern.indexOf(":]", i + 1);
      const posix = end === -1 ? undefined : POSIX_CLASSES[pattern.slice(i + 1, end)];
      if (posix) {
        ranges.push(...posix);
        i = end + 2;
        first = false;
        continue;
      }
    }
    first = false;
    const code = ch.charCodeAt(0);
    if (i < pattern.length && pattern[i] === "-" && i + 1 < pattern.length && pattern[i + 1] !== "]") {
      let end = pattern[i + 1];
      i += 2;
      if (end === "\\" && i < pattern.length) {
        end = pattern[i];
        i += 1;
      }
      const endCode = end.charCodeAt(0);
      ranges.push(code <= endCode ? [code, endCode] : [endCode, code]);
    } else {
      ranges.push([code, code]);
    }
  }
  return null;
}

/**
 * Wildcard match for a single path component. Dynamic programming over
 * (token, character) keeps it polynomial and free of backtracking blow-ups.
 */
function matchTokens(tokens: GlobToken[], part: string): boolean {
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
        const code = part.charCodeAt(j);
        const matches =
          token.kind === "question"
            ? true
            : token.kind === "literal"
              ? part[j] === token.char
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
  const parts = relPath.split("/").filter(Boolean);
  const lastIsGlobstar =
    rule.segments.length > 0 && rule.segments[rule.segments.length - 1].globstar;
  // A trailing /** is special: git matches a directory with it but not a file
  // that merely shares the directory's name.
  const count = lastIsGlobstar ? rule.segments.length - 1 : rule.segments.length;
  let reachable = new Array<boolean>(parts.length + 1).fill(false);
  reachable[0] = true;

  for (let index = 0; index < count; index += 1) {
    const segment = rule.segments[index];
    const next = new Array<boolean>(parts.length + 1).fill(false);
    if (segment.globstar) {
      let any = false;
      for (let k = 0; k <= parts.length; k += 1) {
        if (reachable[k]) any = true;
        next[k] = any;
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
    for (let k = 0; k <= parts.length; k += 1) {
      if (!reachable[k]) continue;
      // The globstar consumes the remainder, so a prefix match counts. A
      // negated rule does not match the directory itself: git only unignores
      // what the pattern covers, and `!foo/**` does not cover `foo`.
      if (k < parts.length) {
        // A directory-only rule never matches a file, even when the globstar
        // consumed the file's name: git keeps `foo/a.txt` for `foo/**/`. The
        // one-shot prefix query keeps the old answer, like `git check-ignore`.
        if (!rule.directoryOnly || isDir || allowPrefix) return true;
        continue;
      }
      if (allowPrefix && !rule.negated && isDir) return true;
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
