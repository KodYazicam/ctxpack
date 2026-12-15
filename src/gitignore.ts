import { readFileSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";

export interface IgnoreRule {
  negated: boolean;
  directoryOnly: boolean;
  pattern: string;
  regex: RegExp;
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

export function loadIgnoreRules(root: string, extra: string[] = []): IgnoreRule[] {
  const lines: string[] = [...DEFAULT_IGNORES];
  const gitignore = join(root, ".gitignore");
  if (existsSync(gitignore)) {
    lines.push(...readFileSync(gitignore, "utf8").split(/\r?\n/));
  }
  lines.push(...extra);
  return compileLines(lines, "");
}

export function loadNestedIgnore(absDir: string, relDir: string): IgnoreRule[] {
  const file = join(absDir, ".gitignore");
  if (!existsSync(file)) return [];
  const prefix = relDir === "." || relDir === "" ? "" : relDir.replace(/\\/g, "/");
  return compileLines(readFileSync(file, "utf8").split(/\r?\n/), prefix);
}

function compileLines(lines: string[], base: string): IgnoreRule[] {
  return lines
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => compileRule(line, base));
}

function compileRule(raw: string, base: string): IgnoreRule {
  let pattern = raw;
  const negated = pattern.startsWith("!");
  if (negated) pattern = pattern.slice(1);
  const directoryOnly = pattern.endsWith("/");
  if (directoryOnly) pattern = pattern.slice(0, -1);
  const leadingSlash = pattern.startsWith("/");
  if (leadingSlash) pattern = pattern.slice(1);
  // Git anchors a pattern that contains a separator anywhere but at the end
  // (a trailing slash is only the directory marker). Patterns without one
  // match at any depth.
  const anchoredToRoot = leadingSlash || pattern.includes("/");
  if (base) {
    const prefix = base.endsWith("/") ? base : `${base}/`;
    pattern = anchoredToRoot ? `${prefix}${pattern}` : `${prefix}**/${pattern}`;
  }
  const regex = globToRegExp(pattern, Boolean(base) || anchoredToRoot);
  return { negated, directoryOnly, pattern: raw, regex };
}

/**
 * Compile a single gitignore-style glob (used by `--include`). Negation,
 * directory markers, and anchoring follow the same rules as `.gitignore`.
 */
export function compileGlob(raw: string): RegExp {
  return compileRule(raw, "").regex;
}

const GLOBSTAR_SLASH = "\u0000gss\u0000";
const GLOBSTAR = "\u0000gs\u0000";
const STAR = "\u0000s\u0000";
const QUESTION = "\u0000q\u0000";

function globToRegExp(pattern: string, anchored: boolean): RegExp {
  if (pattern.length > 1024 || pattern.includes("\u0000")) {
    return /(?!)/;
  }
  const tokenized = pattern
    .replaceAll("**/", GLOBSTAR_SLASH)
    .replaceAll("**", GLOBSTAR)
    .replaceAll("*", STAR)
    .replaceAll("?", QUESTION);
  const escaped = tokenized.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  const source = escaped
    .replaceAll(GLOBSTAR_SLASH, "(?:.*/)?")
    .replaceAll(GLOBSTAR, ".*")
    .replaceAll(STAR, "[^/]*")
    .replaceAll(QUESTION, "[^/]");
  const prefix = anchored ? "^" : "(?:^|.*/)";
  return new RegExp(`${prefix}${source}(?:/.*)?$`);
}

export function isIgnored(relPath: string, rules: IgnoreRule[], isDir: boolean): boolean {
  const normalized = relPath.split(sep).join("/");
  let ignored = false;
  for (const rule of rules) {
    if (ruleMatches(rule, normalized, isDir)) ignored = !rule.negated;
  }
  return ignored;
}

/**
 * A rule written as `name/` only applies to directories. A file that merely
 * shares the name must be kept, while files *inside* such a directory still
 * match through their ancestor components.
 */
function ruleMatches(rule: IgnoreRule, relPath: string, isDir: boolean): boolean {
  if (!rule.directoryOnly) return rule.regex.test(relPath);
  const parts = relPath.split("/").filter(Boolean);
  const directoryParts = isDir ? parts : parts.slice(0, -1);
  for (let i = 1; i <= directoryParts.length; i += 1) {
    if (rule.regex.test(`${directoryParts.slice(0, i).join("/")}/`)) return true;
  }
  return false;
}

export function toRelative(root: string, abs: string): string {
  const rel = relative(root, abs);
  return rel === "" ? "." : rel.split(sep).join("/");
}
