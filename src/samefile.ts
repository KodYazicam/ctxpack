import { lstatSync, readlinkSync, statSync } from "node:fs";
import { join, parse, sep, isAbsolute } from "node:path";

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
 *
 * The path is resolved left to right, one component at a time, and `..` is
 * applied to the components already resolved - never to the unresolved tail.
 * The kernel follows `link` first and only then steps to its parent, so with
 * `link -> real/deep` the path `link/../x` names `real/x`, while a lexical
 * `resolve()` would collapse it to `x` and name a different file. That
 * difference is what lets `--out` and `--summary` be compared as files.
 */
export function canonicalPath(path: string): string {
  // Make the path absolute without `resolve()`: it would collapse `..`
  // lexically, before a link on the way could be followed.
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  let root = parse(absolute).root;
  const pending = absolute
    .slice(root.length)
    .split(sep)
    .filter((part) => part !== "" && part !== ".");
  // The resolved directory, plus the stack of its ancestors so `..` can step
  // back without a lexical join.
  const ancestors: string[] = [];
  let current = root;
  const descend = (part: string): void => {
    ancestors.push(current);
    current = join(current, part);
  };
  const ascend = (): void => {
    current = ancestors.pop() ?? root;
  };
  let hops = 0;
  // Components below a missing one cannot exist, so they are not checked.
  // `..` can step back to an existing directory, though: resolution resumes
  // there, so a link after the step back is followed like `realpath -m` does.
  let missingDepth = 0;
  while (pending.length > 0) {
    const part = pending.shift() as string;
    if (part === "") continue;
    if (part === ".") continue;
    if (part === "..") {
      ascend();
      if (missingDepth > 0) missingDepth -= 1;
      continue;
    }
    if (missingDepth > 0) {
      descend(part);
      missingDepth += 1;
      continue;
    }
    const candidate = join(current, part);
    let link: string | undefined;
    try {
      if (lstatSync(candidate).isSymbolicLink()) link = readlinkSync(candidate);
    } catch {
      descend(part);
      missingDepth = 1;
      continue;
    }
    if (link === undefined) {
      descend(part);
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) {
      descend(part);
      for (const rest of pending) {
        if (rest === "..") ascend();
        else if (rest !== "" && rest !== ".") descend(rest);
      }
      break;
    }
    // Prepend the raw target, not a resolved one: a `..` inside it is applied
    // after any link it follows, exactly like the components the user wrote.
    const target = link;
    if (isAbsolute(target)) {
      ancestors.length = 0;
      root = parse(target).root;
      current = root;
    }
    for (const targetPart of target.split(sep).reverse()) {
      if (targetPart !== "") pending.unshift(targetPart);
    }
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
