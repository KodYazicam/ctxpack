import { readFileSync } from "node:fs";
import { sep } from "node:path";
import { displayPathBytes, listedPathLine } from "./rawpath.js";

/**
 * Normalize a path from a file list exactly like the walker normalizes its
 * relative paths: the platform separator becomes `/`, and a leading `./` is
 * dropped. A backslash is an ordinary filename character on POSIX, so it is
 * only treated as a separator on Windows.
 */
export function normalizeListedPath(path: string): string {
  return path.split(sep).join("/").replace(/^\.\//, "");
}

/**
 * Paths listed in a file: one per line, or NUL-separated when the content
 * contains a NUL byte (the format of `git ls-files -z`). A UTF-8 BOM is
 * dropped, and a line may end in exactly one CR, so a CRLF file behaves like
 * an LF one. Blank entries are skipped; nothing else is trimmed, because a
 * file name may start or end with spaces, and `#` is a valid file name, not a
 * comment.
 */
export function parsePathList(text: string): string[] {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const entries = withoutBom.includes("\0")
    ? withoutBom.split("\0")
    : withoutBom.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  return entries.filter((entry) => entry !== "");
}

/**
 * Byte form of [parsePathList]. A list produced by git may contain a path
 * that is not valid UTF-8 (`-z` output, or any name git quotes); each entry is
 * kept in the display form the walker reports, so a raw and a quoted list
 * address the same files.
 */
function parsePathListBytes(data: Buffer): string[] {
  const text =
    data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf
      ? data.subarray(3)
      : data;
  const entries: Buffer[] = [];
  // A NUL-separated list is git's -z output: every entry is the raw path, never
  // quoted, so it is only put into the display form. A newline-separated list
  // may contain git's whole-path quoting, which [listedPathLine] decodes.
  const nulSeparated = text.includes(0);
  if (nulSeparated) {
    let start = 0;
    for (let i = 0; i <= text.length; i += 1) {
      if (i === text.length || text[i] === 0) {
        entries.push(text.subarray(start, i));
        start = i + 1;
      }
    }
  } else {
    let start = 0;
    for (let i = 0; i <= text.length; i += 1) {
      if (i === text.length || text[i] === 0x0a) {
        let end = i;
        if (end > start && text[end - 1] === 0x0d) end -= 1;
        entries.push(text.subarray(start, end));
        start = i + 1;
      }
    }
  }
  return entries
    .filter((entry) => entry.length > 0)
    .map((entry) => (nulSeparated ? displayPathBytes(entry) : listedPathLine(entry)));
}

export interface ReadPathListsOptions {
  /** Reads standard input for a `-` entry. Injectable for tests. */
  readStdin?: () => string | Buffer;
}

/**
 * Read one or more path-list files and merge them in order, without
 * duplicates. `-` reads standard input and can be used at most once. A file
 * that cannot be read is an error: a list that silently contributed nothing
 * would quietly pack the wrong set of files.
 */
export function readPathLists(paths: string[], options: ReadPathListsOptions = {}): string[] {
  const readStdin = options.readStdin ?? (() => readFileSync(0));
  const merged = new Set<string>();
  let stdinRead = false;
  for (const path of paths) {
    let data: string | Buffer;
    if (path === "-") {
      if (stdinRead) throw new Error('files-from: "-" can be read only once');
      stdinRead = true;
      try {
        data = readStdin();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`cannot read files-from -: ${message}`);
      }
    } else {
      try {
        data = readFileSync(path);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`cannot read files-from ${path}: ${message}`);
      }
    }
    for (const entry of parsePathListBytes(
      typeof data === "string" ? Buffer.from(data, "utf8") : data,
    )) {
      merged.add(entry);
    }
  }
  return [...merged];
}

/**
 * Combine the two sources of an exact-path filter: paths from git and paths
 * listed in a file. Either alone is used as-is; both together intersect, so
 * `--since` and `--files-from` narrow each other instead of one silently
 * winning. An empty array is a real filter that keeps nothing.
 */
export function combinePathFilters(
  gitPaths: string[] | undefined,
  listedPaths: string[] | undefined,
): string[] | undefined {
  if (gitPaths === undefined) return listedPaths;
  if (listedPaths === undefined) return gitPaths;
  const listed = new Set(listedPaths.map(normalizeListedPath));
  return gitPaths.filter((path) => listed.has(normalizeListedPath(path)));
}
