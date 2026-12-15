import { readdirSync, statSync, readFileSync, realpathSync } from "node:fs";
import { join, extname, sep } from "node:path";
import {
  compileGlob,
  loadIgnoreRules,
  loadNestedIgnore,
  isIgnored,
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
}

export interface FileEntry {
  path: string;
  absPath: string;
  size: number;
  content: string;
  truncated: boolean;
}

interface WalkContext {
  root: string;
  rootReal: string;
  maxBytes: number;
  include: RegExp[] | undefined;
  files: FileEntry[];
  seen: Set<string>;
}

export function walkFiles(options: WalkOptions): FileEntry[] {
  const root = options.root;
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return [];
  }
  const rules = loadIgnoreRules(root, options.extraIgnore ?? []);
  const include = (options.include ?? [])
    .map((pattern) => pattern.replace(/^\.\//, ""))
    .filter(Boolean)
    .map(compileGlob);
  const context: WalkContext = {
    root,
    rootReal,
    maxBytes: options.maxFileBytes ?? 200_000,
    include: include.length ? include : undefined,
    files: [],
    seen: new Set(),
  };
  visit(root, rules, context);
  context.files.sort((a, b) => a.path.localeCompare(b.path));
  return context.files;
}

function isWithin(root: string, target: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

function visit(dir: string, rules: IgnoreRule[], context: WalkContext): void {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return;
  }
  // A directory symlink may point outside the requested root or back into a
  // directory we already walked; skip both.
  if (!isWithin(context.rootReal, real)) return;
  if (context.seen.has(real)) return;
  context.seen.add(real);

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  const relDir = toRelative(context.root, dir);
  // The root .gitignore is already part of `rules`; do not load it twice.
  const nested = relDir === "." ? [] : loadNestedIgnore(dir, relDir);
  const localRules = nested.length ? [...rules, ...nested] : rules;

  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const rel = toRelative(context.root, abs);
    const symlink = entry.isSymbolicLink();
    let isDir = entry.isDirectory();
    if (symlink) {
      try {
        isDir = statSync(abs).isDirectory();
      } catch {
        continue; // dangling link
      }
    }
    if (isIgnored(rel, localRules, isDir)) continue;
    if (isDir) {
      visit(abs, localRules, context);
      continue;
    }
    if (symlink) {
      // Follow file links only when they stay inside the requested root.
      let target: string;
      try {
        target = realpathSync(abs);
      } catch {
        continue;
      }
      if (!isWithin(context.rootReal, target)) continue;
    }
    if (context.include && !context.include.some((regex) => regex.test(rel))) continue;
    if (BINARY_EXT.has(extname(entry.name).toLowerCase())) continue;
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    let raw: Buffer;
    try {
      raw = readFileSync(abs);
    } catch {
      continue;
    }
    if (looksBinary(raw)) continue;
    const truncated = raw.length > context.maxBytes;
    const end = truncated ? utf8Boundary(raw, context.maxBytes) : raw.length;
    context.files.push({
      path: rel,
      absPath: abs,
      size: stat.size,
      content: raw.subarray(0, end).toString("utf8"),
      truncated,
    });
  }
}

/** Largest offset <= max that does not split a UTF-8 sequence. */
function utf8Boundary(buffer: Buffer, max: number): number {
  if (buffer.length <= max) return buffer.length;
  let end = max;
  while (end > 0 && (buffer[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  return end;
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

export function buildTree(paths: string[]): string {
  const root: Record<string, unknown> = {};
  for (const path of paths) {
    const parts = path.split("/");
    let node = root;
    for (const part of parts) {
      node[part] ??= {};
      node = node[part] as Record<string, unknown>;
    }
  }
  return renderTree(root, "").join("\n");
}

function renderTree(node: Record<string, unknown>, prefix: string): string[] {
  const names = Object.keys(node).sort();
  const lines: string[] = [];
  names.forEach((name, index) => {
    const last = index === names.length - 1;
    const branch = last ? "└── " : "├── ";
    lines.push(`${prefix}${branch}${name}`);
    const child = node[name] as Record<string, unknown>;
    if (Object.keys(child).length > 0) {
      const next = prefix + (last ? "    " : "│   ");
      lines.push(...renderTree(child, next));
    }
  });
  return lines;
}
