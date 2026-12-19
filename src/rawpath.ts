import { isUtf8 } from "node:buffer";
import { quotePathBytes, unquotePathBytes } from "./escape.js";

/**
 * A path that is not valid UTF-8 cannot be carried as a JS string. Every path
 * surface (the pack tree, the JSON output, --files-from, the reports) keeps
 * such a path in git's C-style quoted form instead: `"bad\377name.txt"`.
 * A valid name is unchanged, so ordinary repositories look exactly as before,
 * and a quoted component is the only place a path string can contain a
 * backslash escape.
 */
export function displayComponent(name: Buffer): string {
  return isUtf8(name) ? name.toString("utf8") : quotePathBytes(name);
}

/** Split a raw `/`-separated path into its components. */
export function splitPathBytes(path: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i <= path.length; i += 1) {
    if (i === path.length || path[i] === 0x2f) {
      parts.push(path.subarray(start, i));
      start = i + 1;
    }
  }
  return parts;
}

/** A whole raw path in the byte-preserving display form. */
export function displayPathBytes(path: Buffer): string {
  return splitPathBytes(path).map(displayComponent).join("/");
}

/**
 * The raw bytes of a display component when it can only stand for an invalid
 * UTF-8 name, i.e. it is quoted and unquotes to bytes that are not valid
 * UTF-8. A quoted-looking component that unquotes to a valid name is treated
 * as the literal name it is: ctxpack only quotes invalid names.
 */
export function quotedComponentBytes(part: string): Buffer | undefined {
  if (part.length < 2 || part[0] !== '"' || part[part.length - 1] !== '"') return undefined;
  if (!part.includes("\\")) return undefined;
  const bytes = unquotePathBytes(part);
  if (bytes === null || isUtf8(bytes)) return undefined;
  return bytes;
}

/**
 * One entry of a path list (git ls-files output, raw or quoted) in the
 * display form. A quoted component is decoded when it carries escapes: git
 * quotes non-ASCII bytes by default, and the decoded name is what the walker
 * reports. A component that is not valid UTF-8 is re-quoted, so a raw
 * NUL-separated list (`git ls-files -z`) and a quoted list address the same
 * files.
 */
export function listedPathEntry(entry: Buffer): string {
  return splitPathBytes(entry)
    .map((part) => {
      if (!isUtf8(part)) return quotePathBytes(part);
      const text = part.toString("utf8");
      if (text.length >= 2 && text[0] === '"' && text[text.length - 1] === '"' && text.includes("\\")) {
        const bytes = unquotePathBytes(text);
        if (bytes !== null) return displayComponent(bytes);
      }
      return text;
    })
    .join("/");
}
