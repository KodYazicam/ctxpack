import { statSync } from "node:fs";
import type { IgnorePattern } from "./gitignore.js";
import { estimateTokens } from "./tokens.js";
import { redactSecrets, findSecrets, type SecretHit } from "./secrets.js";
import { filterSecretFiles } from "./secret-files.js";
import { walkFiles, buildTree, displayPath, type FileEntry, type SkippedPath } from "./walk.js";

export type OutputFormat = "markdown" | "xml" | "json";

export interface PackOptions {
  root: string;
  maxTokens?: number;
  format?: OutputFormat;
  extraIgnore?: IgnorePattern[];
  include?: string[];
  /** Apply the built-in noise ignores. Defaults to true. Secret files are always skipped. */
  defaultIgnores?: boolean;
  /** CLI-only escape hatch for the secret-file denylist. */
  allowSecretFiles?: boolean;
  redact?: boolean;
  tree?: boolean;
  maxFileBytes?: number;
  /** Absolute paths that must never be packed (e.g. the CLI's own output). */
  skipPaths?: string[];
  /** Exact relative paths to keep (e.g. files changed since a git ref). */
  onlyPaths?: string[];
  /**
   * Text prepended to the pack: an instruction, a ticket, or a note for the
   * model. It counts against the token budget like any other output.
   */
  header?: string;
  /**
   * Diagnostic hook for every path the pack skips (ignore rules, the
   * secret-file denylist, binary detection, include/onlyPaths filters, …).
   * The CLI uses it for `--verbose`; the pack itself is unchanged.
   */
  onSkip?: (skip: SkippedPath) => void;
}

export interface PackedFile {
  path: string;
  tokens: number;
  size: number;
  truncated: boolean;
  content: string;
  kept: boolean;
  /**
   * Absolute path of the source file on disk, for a caller that needs to read
   * it again (a truncated file's digest in `diff`). It is not part of the
   * rendered pack. A file name that is not valid UTF-8 is carried as a Buffer,
   * because a string cannot address those bytes.
   */
  sourcePath?: string | Buffer;
}

export interface PackResult {
  files: PackedFile[];
  dropped: PackedFile[];
  tree: string;
  tokens: number;
  secrets: Array<SecretHit & { path: string }>;
  redactedCount: number;
  output: string;
}

/**
 * Pseudo path for a secret hit that comes from `--header`: the header is part
 * of the rendered output but belongs to no file. `--fail-on-secrets` and the
 * MCP stats count it like any other hit.
 */
const HEADER_PATH = "<header>";

/**
 * Dependency manifests describe what a project is and needs. The pattern is
 * case-insensitive because ecosystem names are (`Cargo.toml`, `Gemfile`,
 * `Package.swift`), and it matches at any depth like the README rule: a
 * monorepo package's manifest matters as much as the root's.
 */
const MANIFEST =
  /(^|\/)(?:package\.json|deno\.jsonc?|pyproject\.toml|setup\.py|setup\.cfg|pipfile|requirements(?:[-.][^/]*)?\.txt|cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|build\.sbt|gemfile|[^/]+\.gemspec|composer\.json|[^/]+\.(?:cs|fs|vb)proj|[^/]+\.sln|package\.swift|pubspec\.yaml|mix\.exs|[^/]+\.cabal|stack\.yaml|deps\.edn|project\.clj|flake\.nix)$/i;

/** Build and tool configuration: how the project is compiled and run. */
const BUILD_CONFIG =
  /(^|\/)(?:makefile|gnumakefile|justfile|cmakelists\.txt|meson\.build|dockerfile|containerfile|(?:docker-)?compose\.ya?ml|tsconfig(?:\.[^/]+)?\.json)$/i;

/** Source files of the languages a repository is likely to be written in. */
const SOURCE_EXT =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|swift|cs|rb|php|c|h|cc|cpp|cxx|hpp|scala|clj|hs|ml|lua|pl|r|jl|zig|dart|ex|exs|vue|svelte|astro|sql|sh|bash)$/i;

const PRIORITY_BOOST: Array<{ test: (p: string) => boolean; boost: number }> = [
  { test: (p) => /(^|\/)readme(\.[a-z]+)?$/i.test(p), boost: 8 },
  { test: (p) => MANIFEST.test(p), boost: 7 },
  // Every directory rule matches at any depth: a monorepo package's src/ is
  // as much source as the root's, exactly like the README and manifest rules.
  { test: (p) => /(^|\/)(?:src|lib)\//.test(p), boost: 5 },
  { test: (p) => /(^|\/)index\.[a-z]+$/.test(p), boost: 4 },
  { test: (p) => BUILD_CONFIG.test(p), boost: 4 },
  { test: (p) => SOURCE_EXT.test(p), boost: 3 },
  { test: (p) => /(^|\/)tests?\//.test(p), boost: 1 },
  { test: (p) => /(^|\/)docs\//.test(p), boost: 1 },
];

function score(file: FileEntry): number {
  let s = 0;
  for (const rule of PRIORITY_BOOST) if (rule.test(file.path)) s += rule.boost;
  s -= Math.log10(Math.max(file.size, 10));
  return s;
}

export function pack(options: PackOptions): PackResult {
  const maxTokens = options.maxTokens ?? 80_000;
  const format = options.format ?? "markdown";
  const redact = options.redact ?? true;
  const treeEnabled = options.tree !== false;
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    throw new Error("maxTokens must be a positive number");
  }
  if (format !== "markdown" && format !== "xml" && format !== "json") {
    throw new Error(`format must be markdown, xml, or json (got: ${String(format)})`);
  }
  if (options.header !== undefined && typeof options.header !== "string") {
    throw new Error("header must be a string");
  }
  // The header is content: it reaches the output exactly like a file body, so
  // it is redacted and reported like one. A secret pasted into an instruction
  // (a leaked token to rotate, a ticket with a key) must not bypass redaction
  // or --fail-on-secrets.
  const rawHeader = options.header ?? "";
  const headerSecrets = findSecrets(rawHeader);
  const headerRedaction = redact ? redactSecrets(rawHeader) : { text: rawHeader, count: 0 };
  const header = headerRedaction.text;
  assertRoot(options.root);

  const entries = filterSecretFiles(
    walkFiles({
      root: options.root,
      extraIgnore: options.extraIgnore,
      include: options.include,
      defaultIgnores: options.defaultIgnores,
      allowSecretFiles: options.allowSecretFiles,
      maxFileBytes: options.maxFileBytes,
      skipPaths: options.skipPaths,
      onlyPaths: options.onlyPaths,
      onSkip: options.onSkip,
    }),
    options.allowSecretFiles,
    (file) => options.onSkip?.({ path: file.path, reason: "secret" }),
  );

  const secrets: Array<SecretHit & { path: string }> = [];
  const redactedByPath = new Map<string, number>();
  const ranked = entries
    .map((entry) => {
      const found = findSecrets(entry.content);
      for (const hit of found) secrets.push({ ...hit, path: entry.path });
      let content = entry.content;
      if (redact) {
        const redacted = redactSecrets(content);
        content = redacted.text;
        redactedByPath.set(entry.path, redacted.count);
      }
      if (entry.truncated) content += "\n\n/* [truncated by ctxpack] */\n";
      return {
        path: entry.path,
        size: entry.size,
        truncated: entry.truncated,
        content,
        tokens: estimateTokens(content),
        kept: false,
        sourcePath: entry.absPath,
        _score: score(entry),
      };
    })
    .sort((a, b) => b._score - a._score);

  const kept: PackedFile[] = [];
  const dropped: PackedFile[] = [];
  let used = estimateTokens(render({ files: [], tree: "", format, root: options.root, header }));

  for (const file of ranked) {
    const { _score, ...rest } = file;
    void _score;
    const cost = rest.tokens + fenceOverhead(format);
    if (used + cost > maxTokens) {
      dropped.push({ ...rest, kept: false });
      continue;
    }
    kept.push({ ...rest, kept: true });
    used += cost;
  }

  let packed = renderPack(kept, treeEnabled, format, options.root, header);
  if (packed.tokens > maxTokens && kept.length > 0) {
    // The per-file estimate does not know about the tree, headings, or JSON
    // punctuation. Trim to the largest prefix that actually fits.
    let low = 0;
    let high = kept.length;
    let best = 0;
    if (renderPack(kept.slice(0, 0), treeEnabled, format, options.root, header).tokens <= maxTokens) {
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        if (renderPack(kept.slice(0, mid), treeEnabled, format, options.root, header).tokens <= maxTokens) {
          best = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
    }
    for (const file of kept.splice(best)) dropped.push({ ...file, kept: false });
    packed = renderPack(kept, treeEnabled, format, options.root, header);
  }
  // Guard against estimator rounding at the boundary.
  while (packed.tokens > maxTokens && kept.length > 0) {
    const file = kept.pop() as PackedFile;
    dropped.push({ ...file, kept: false });
    packed = renderPack(kept, treeEnabled, format, options.root, header);
  }
  // The first pass drops a file on an optimistic cost and the trim only
  // shortens the kept prefix, so a tight budget can empty the pack while a
  // dropped file would fit on its own. Rescue the best one instead of
  // returning an empty pack with most of the budget unused.
  if (kept.length === 0) {
    for (let i = 0; i < dropped.length; i += 1) {
      const candidate = renderPack([dropped[i]], treeEnabled, format, options.root, header);
      if (candidate.tokens <= maxTokens) {
        kept.push({ ...dropped[i], kept: true });
        dropped.splice(i, 1);
        packed = candidate;
        break;
      }
    }
  }

  // The result describes the pack, not every walked file: a secret (or a
  // redaction) in a file the budget dropped never reached the output.
  const keptPaths = new Set(kept.map((file) => file.path));
  return {
    files: kept,
    dropped,
    tree: packed.tree,
    tokens: packed.tokens,
    // The header is always in the output, even when no file fits, so its hits
    // are reported independently of the kept set.
    secrets: [
      ...headerSecrets.map((hit) => ({ ...hit, path: HEADER_PATH })),
      ...secrets.filter((hit) => keptPaths.has(hit.path)),
    ],
    redactedCount:
      headerRedaction.count +
      kept.reduce((sum, file) => sum + (redactedByPath.get(file.path) ?? 0), 0),
    output: packed.output,
  };
}

export interface PackPart {
  /** 1-based position in the series. */
  index: number;
  files: PackedFile[];
  tree: string;
  tokens: number;
  output: string;
}

export interface SplitPackOptions {
  root: string;
  /** Token budget of a single part. */
  maxTokens: number;
  format?: OutputFormat;
  tree?: boolean;
  /** Text prepended to every part, exactly like a one-shot pack. */
  header?: string;
  /** Redact secrets in the header. Defaults to true, like a one-shot pack. */
  redact?: boolean;
}

/**
 * Split a packed file list into a series of self-contained packs, each within
 * its own token budget. Files keep their rank order, and every part is
 * rendered exactly like a one-shot pack (header, tree of its own files, and
 * attribution), so each part is valid on its own in every format.
 *
 * A single file that cannot fit alone still gets its own part: dropping it
 * would lose content silently, and the caller can see the overflow in
 * `tokens`.
 */
export function splitPack(files: PackedFile[], options: SplitPackOptions): PackPart[] {
  const maxTokens = options.maxTokens;
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    throw new Error("maxTokens must be a positive number");
  }
  const format = options.format ?? "markdown";
  if (format !== "markdown" && format !== "xml" && format !== "json") {
    throw new Error(`format must be markdown, xml, or json (got: ${String(format)})`);
  }
  if (options.header !== undefined && typeof options.header !== "string") {
    throw new Error("header must be a string");
  }
  const treeEnabled = options.tree !== false;
  const redact = options.redact ?? true;
  // Every part repeats the header, so every part must be redacted on its own:
  // splitPack is public and may be called with raw text.
  const header = redact ? redactSecrets(options.header ?? "").text : (options.header ?? "");
  const renderPart = (part: PackedFile[]) =>
    renderPack(part, treeEnabled, format, options.root, header);
  const toPart = (chosen: PackedFile[]): PackPart => {
    const rendered = renderPart(chosen);
    return {
      index: 0,
      files: chosen,
      tree: rendered.tree,
      tokens: rendered.tokens,
      output: rendered.output,
    };
  };

  if (files.length === 0) return [{ ...toPart([]), index: 1 }];

  const parts: PackPart[] = [];
  let rest = files;
  while (rest.length > 0) {
    // Rendered tokens grow with the number of files. Probe 1, 2, 4, … files
    // until a prefix no longer fits, then binary-search only inside that
    // bracket. Starting the search at half of the remainder (the old
    // behaviour) re-rendered most of the pack for every part when a part only
    // held one or two files; the probe costs O(k) renders of O(k) files for a
    // part of k files. At least one file is always taken.
    let best = 0;
    let probe = 1;
    while (probe <= rest.length && renderPart(rest.slice(0, probe)).tokens <= maxTokens) {
      best = probe;
      probe *= 2;
    }
    let low = best + 1;
    let high = Math.min(probe - 1, rest.length);
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (renderPart(rest.slice(0, mid)).tokens <= maxTokens) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (best === 0) best = 1;
    parts.push({ ...toPart(rest.slice(0, best)), index: parts.length + 1 });
    rest = rest.slice(best);
  }
  return parts;
}

export function assertRoot(root: string): void {
  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw new Error(`root does not exist: ${root}`);
  }
  if (!stat.isDirectory()) throw new Error(`root is not a directory: ${root}`);
}

function renderPack(
  files: PackedFile[],
  treeEnabled: boolean,
  format: OutputFormat,
  root: string,
  header: string,
): { tree: string; output: string; tokens: number } {
  const tree = treeEnabled ? buildTree(files.map((file) => file.path)) : "";
  const output = render({ files, tree, format, root, header });
  return { tree, output, tokens: estimateTokens(output) };
}

function fenceOverhead(format: OutputFormat): number {
  return format === "markdown" ? 24 : format === "xml" ? 16 : 8;
}

/**
 * A fence longer than every backtick run in the content, so a block cannot be
 * closed early. One pass over the content: growing the candidate and
 * re-searching for it was quadratic on a long run (a 200 KB file of backticks
 * took about 26 seconds).
 */
function uniqueFence(content: string): string {
  let longest = 0;
  let run = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 0x60) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return "`".repeat(Math.max(3, longest + 1));
}

function render(input: {
  files: PackedFile[];
  tree: string;
  format: OutputFormat;
  root: string;
  header: string;
}): string {
  const trimmedHeader = input.header.trimEnd();
  const header = trimmedHeader ? `${trimmedHeader}\n` : "";
  if (input.format === "json") {
    return JSON.stringify(
      {
        generator: "ctxpack",
        author: "KodYazicam",
        root: input.root,
        ...(trimmedHeader ? { header: trimmedHeader } : {}),
        tree: input.tree,
        files: input.files.map(({ path, tokens, size, truncated, content }) => ({
          path,
          tokens,
          size,
          truncated,
          content,
        })),
      },
      null,
      2,
    );
  }
  if (input.format === "xml") {
    const files = input.files
      .map(
        (f) =>
          `<file path="${escapeXmlAttribute(f.path)}" tokens="${f.tokens}">\n${escapeXml(f.content)}\n</file>`,
      )
      .join("\n");
    const tree = input.tree ? `<tree>\n${escapeXml(input.tree)}\n</tree>\n` : "";
    const head = trimmedHeader ? `<header>${escapeXml(trimmedHeader)}</header>\n` : "";
    return `<context generator="ctxpack" author="KodYazicam">\n${head}${tree}${files}\n</context>\n`;
  }
  const parts: string[] = [];
  if (header) parts.push(trimmedHeader, ``);
  parts.push(
    `# Context pack`,
    ``,
    `Generated by [ctxpack](https://github.com/KodYazicam/ctxpack) — KodYazicam.`,
    ``,
  );
  if (input.tree) {
    // A file name may itself contain a fence, so the tree needs a longer one
    // than any backtick run it contains, exactly like file content below.
    const fence = uniqueFence(input.tree);
    parts.push(`## Repository tree`, ``, fence, input.tree, fence, ``);
  }
  for (const file of input.files) {
    const lang = langFromPath(file.path);
    const fence = uniqueFence(file.content);
    parts.push(
      `## ${displayPath(file.path)}`,
      ``,
      `${fence}${lang}`,
      file.content.trimEnd(),
      fence,
      ``,
    );
  }
  return parts.join("\n");
}

function langFromPath(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "ts",
    tsx: "tsx",
    js: "js",
    jsx: "jsx",
    py: "python",
    rs: "rust",
    go: "go",
    json: "json",
    md: "md",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
    sh: "bash",
    css: "css",
    html: "html",
    sql: "sql",
  };
  return map[ext] ?? "";
}

function escapeXml(value: string): string {
  return (
    value
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&apos;")
      // A literal carriage return does not survive an XML parser: CRLF and a
      // lone CR are both normalized to LF before the document is read. A
      // character reference is exempt from that step, so it is the only way
      // to keep a Windows file or a lone CR byte-exact. Inserted after the
      // ampersand escape so the reference itself is not escaped.
      .replaceAll("\r", "&#13;")
  );
}

/**
 * Characters XML 1.0 cannot carry at all, not even as a character reference
 * (the Char production excludes them). [escapeXml] drops them from content,
 * which is the documented behaviour for a file body; a path is an identifier,
 * so dropping one would let two different files share a single attribute.
 */
const XML_UNREPRESENTABLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/**
 * Attribute values are normalized by every XML parser: a literal tab,
 * newline, or carriage return becomes a space before the document is read.
 * Character references survive that step, so a path is kept byte-exact.
 * A character XML cannot represent is shown in the same `\uXXXX` display form
 * markdown uses, instead of being deleted. The backslash itself is escaped as
 * `\\` first: a file may be named with the literal text `\u0001`, and without
 * this it would share an attribute with the file named with the character
 * U+0001 - the very ambiguity the display form exists to remove. A reader
 * decodes `\\` as one backslash and `\uXXXX` as an unrepresentable character.
 */
function escapeXmlAttribute(value: string): string {
  const visible = value
    .replaceAll("\\", "\\\\")
    .replace(XML_UNREPRESENTABLE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return escapeXml(visible).replaceAll("\t", "&#9;").replaceAll("\n", "&#10;");
}
