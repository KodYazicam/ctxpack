import { lstatSync, readlinkSync, statSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";

/**
 * A symbolic link chain this long is a loop (the kernel usually gives up at
 * 40 too). Matching stops following and treats the path as its best guess,
 * which makes two loop spellings compare unequal instead of hanging.
 */
const MAX_LINK_HOPS = 40;

/**
 * `resolve()` with symbolic links expanded like `realpath -m`: every existing
 * link is followed, including one whose target does not exist yet, and the
 * non-existent tail is appended unchanged. `realpath()` alone stops at the
 * first missing component, so `out.md` and a dangling link to it would keep
 * comparing as different files.
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const { root } = parse(absolute);
  const pending = absolute
    .slice(root.length)
    .split(sep)
    .filter((part) => part !== "" && part !== ".");
  let current = root;
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift() as string;
    const candidate = join(current, part);
    let link: string | undefined;
    try {
      if (lstatSync(candidate).isSymbolicLink()) link = readlinkSync(candidate);
    } catch {
      // Nothing below a missing component can exist either: keep the rest of
      // the path exactly as it was written.
      return join(candidate, ...pending);
    }
    if (link === undefined) {
      current = candidate;
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) return join(candidate, ...pending);
    const target = resolve(current, link);
    const targetRoot = parse(target).root;
    const targetParts = target
      .slice(targetRoot.length)
      .split(sep)
      .filter((part) => part !== "" && part !== ".");
    current = targetRoot;
    pending.unshift(...targetParts);
  }
  return current;
}

/**
 * True when two paths name the same file, even when they are spelled
 * differently: through a symbolic link (dangling or not), a relative path, or
 * a hard link (same inode, different name). The CLI uses it before writing two
 * outputs, so one can never silently overwrite the other.
 */
export function sameFile(a: string, b: string): boolean {
  const left = canonicalPath(a);
  const right = canonicalPath(b);
  if (left === right) return true;
  try {
    const first = statSync(left);
    const second = statSync(right);
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return false;
  }
}
