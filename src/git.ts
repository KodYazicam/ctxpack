import { execFileSync } from "node:child_process";
import { displayPathBytes } from "./rawpath.js";

export interface ChangedFilesOptions {
  /** Directory to scope the diff to. It must live inside a git work tree. */
  root: string;
  /** Git revision to compare against. Defaults to `HEAD`. */
  ref?: string;
  /** Compare the index (staged changes) instead of the working tree. */
  staged?: boolean;
}

/**
 * Paths that git reports as changed, relative to `root` and using `/`
 * separators. Untracked, non-ignored files are included for a working-tree
 * comparison, because a brand-new file is usually the most relevant context.
 *
 * This shells out to the `git` binary on purpose: ctxpack has no required npm
 * runtime dependency and does not want one just to read a diff.
 */
export function changedFiles(options: ChangedFilesOptions): string[] {
  const explicitRef = options.ref;
  // execFile passes the ref as one argument, but git still parses an argument
  // that starts with "-" as an option: `--since=--output=/tmp/x` made git
  // write a file. A revision never starts with a dash.
  if (explicitRef !== undefined && explicitRef.startsWith("-")) {
    throw new Error(`invalid git revision: ${explicitRef}`);
  }
  const git = (args: string[], input?: string): string => {
    try {
      return execFileSync("git", ["-C", options.root, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        input,
      });
    } catch (error) {
      throw gitError(error, options.root, explicitRef ?? "HEAD");
    }
  };
  // Path lists are read as raw bytes: -z output is unquoted, so a name that
  // is not valid UTF-8 must not go through a lossy string decode before it is
  // matched against the walker's display form.
  const gitRaw = (args: string[]): Buffer => {
    try {
      return execFileSync("git", ["-C", options.root, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw gitError(error, options.root, explicitRef ?? "HEAD");
    }
  };

  // Check the work tree first: without it, `git diff HEAD` reports the
  // confusing "Could not access 'HEAD'" instead of "not a git repository".
  git(["rev-parse", "--is-inside-work-tree"]);
  // A staged comparison needs no revision: git compares the index to HEAD,
  // or to the empty tree on an unborn branch. A working-tree comparison is
  // always relative to HEAD, which a fresh repository does not have yet, so
  // everything is new and the empty tree is the right baseline.
  let ref = explicitRef ?? (options.staged ? undefined : "HEAD");
  if (ref === "HEAD" && !hasHead(git)) {
    ref = git(["mktree"], "").trim();
  }
  const diff = ["diff", "--name-only", "-z", "--no-renames", "--relative"];
  if (options.staged) diff.push("--cached");
  if (ref !== undefined) diff.push(ref);
  diff.push("--", ".");
  // -z disables git's path quoting (core.quotePath): non-ASCII bytes, spaces,
  // and newlines arrive verbatim, NUL-separated.
  const files = new Set(splitNulBytes(gitRaw(diff)).map(displayPathBytes));
  if (!options.staged) {
    for (const file of splitNulBytes(
      gitRaw(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]),
    )) {
      files.add(displayPathBytes(file));
    }
  }
  return [...files].sort();
}

function hasHead(git: (args: string[]) => string): boolean {
  try {
    git(["rev-parse", "--verify", "--quiet", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function splitNulBytes(data: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i <= data.length; i += 1) {
    if (i === data.length || data[i] === 0) {
      if (i > start) parts.push(data.subarray(start, i));
      start = i + 1;
    }
  }
  return parts;
}

function gitError(error: unknown, root: string, ref: string): Error {
  const stderr =
    typeof error === "object" && error !== null && "stderr" in error
      ? String((error as { stderr?: unknown }).stderr ?? "")
      : "";
  const detail = stderr.trim() || (error instanceof Error ? error.message : String(error));
  if (/not a git repository/i.test(detail)) {
    return new Error(`not a git repository: ${root}`);
  }
  if (ref === "HEAD" && /Could not access 'HEAD'|ambiguous argument 'HEAD'|unknown revision/i.test(detail)) {
    return new Error(`HEAD does not point at a commit yet: ${root}`);
  }
  if (/unknown revision|bad revision|ambiguous argument/i.test(detail)) {
    return new Error(`unknown git revision: ${ref}`);
  }
  return new Error(`git failed in ${root}: ${detail}`);
}
