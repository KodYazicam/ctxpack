import { execFileSync } from "node:child_process";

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
  const ref = options.ref ?? "HEAD";
  // execFile passes the ref as one argument, but git still parses an argument
  // that starts with "-" as an option: `--since=--output=/tmp/x` made git
  // write a file. A revision never starts with a dash.
  if (ref.startsWith("-")) throw new Error(`invalid git revision: ${ref}`);
  const git = (args: string[]): string => {
    try {
      return execFileSync("git", ["-C", options.root, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw gitError(error, options.root, ref);
    }
  };

  const diff = ["diff", "--name-only", "-z", "--no-renames", "--relative"];
  if (options.staged) diff.push("--cached");
  diff.push(ref, "--", ".");
  // Check the work tree first: without it, `git diff HEAD` reports the
  // confusing "Could not access 'HEAD'" instead of "not a git repository".
  git(["rev-parse", "--is-inside-work-tree"]);
  // -z disables git's path quoting (core.quotePath): non-ASCII bytes, spaces,
  // and newlines arrive verbatim, NUL-separated.
  const files = new Set(splitNul(git(diff)));
  if (!options.staged) {
    for (const file of splitNul(
      git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]),
    )) {
      files.add(file);
    }
  }
  return [...files].sort();
}

function splitNul(text: string): string[] {
  return text.split("\0").filter(Boolean);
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
