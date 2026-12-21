import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  combinePathFilters,
  normalizeListedPath,
  parsePathList,
  readPathLists,
} from "../src/pathlist.js";
import { displayPathBytes, listedPathEntry, listedPathLine } from "../src/rawpath.js";

function tempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxpack-pathlist-"));
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

describe("parsePathList", () => {
  it("reads one path per line and skips blank entries", () => {
    expect(parsePathList("src/a.ts\n\nREADME.md\n")).toEqual(["src/a.ts", "README.md"]);
    expect(parsePathList("")).toEqual([]);
    expect(parsePathList("\n\r\n")).toEqual([]);
  });

  it("handles CRLF, a final CR, and a UTF-8 BOM", () => {
    expect(parsePathList("a.ts\r\nb.ts\r\n")).toEqual(["a.ts", "b.ts"]);
    expect(parsePathList("a.ts\r")).toEqual(["a.ts"]);
    expect(parsePathList("\uFEFFa.ts\n")).toEqual(["a.ts"]);
  });

  it("splits NUL-separated input, the format of git ls-files -z", () => {
    expect(parsePathList("a.ts\0dir/b b.ts\0")).toEqual(["a.ts", "dir/b b.ts"]);
    // A newline is an ordinary filename character in NUL mode.
    expect(parsePathList("line\nbreak.ts\0")).toEqual(["line\nbreak.ts"]);
    // NUL anywhere selects NUL splitting for the whole input.
    expect(parsePathList("a\nb\0c")).toEqual(["a\nb", "c"]);
  });

  it("does not trim spaces or treat # as a comment", () => {
    expect(parsePathList(" leading.txt \n# not a comment\n")).toEqual([
      " leading.txt ",
      "# not a comment",
    ]);
  });
});

describe("normalizeListedPath", () => {
  it("drops a leading ./ and keeps the rest", () => {
    expect(normalizeListedPath("./src/a.ts")).toBe("src/a.ts");
    expect(normalizeListedPath("src/a.ts")).toBe("src/a.ts");
    expect(normalizeListedPath("././a.ts")).toBe("./a.ts");
  });

  it.skipIf(process.platform === "win32")("keeps a backslash as a POSIX filename character", () => {
    expect(normalizeListedPath("a\\b.txt")).toBe("a\\b.txt");
  });
});

describe("readPathLists", () => {
  it("merges files in order without duplicates", () => {
    const first = tempFile("first.txt", "a.ts\nb.ts\n");
    const second = tempFile("second.txt", "b.ts\nc.ts\n");
    expect(readPathLists([first, second])).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(readPathLists([second, first])).toEqual(["b.ts", "c.ts", "a.ts"]);
    expect(readPathLists([])).toEqual([]);
  });

  it("reads - from stdin at most once", () => {
    const file = tempFile("list.txt", "from-file.ts\n");
    const readStdin = (): string => "from-stdin.ts\n";
    expect(readPathLists(["-", file], { readStdin })).toEqual(["from-stdin.ts", "from-file.ts"]);
    expect(() => readPathLists(["-", "-"], { readStdin })).toThrow(/"-" can be read only once/);
  });

  it("addresses raw and quoted names that are not valid UTF-8", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-pathlist-"));
    const raw = join(dir, "raw.bin");
    writeFileSync(
      raw,
      Buffer.concat([
        Buffer.from("ok.txt\0bad"),
        Buffer.from([0xff]),
        Buffer.from("name.txt\0"),
      ]),
    );
    expect(readPathLists([raw])).toEqual(["ok.txt", '"bad\\377name.txt"']);

    // A quoted list (git ls-files without -z) decodes to the same display form,
    // and a quoted valid non-ASCII name comes back as the name itself.
    const quoted = join(dir, "quoted.txt");
    writeFileSync(quoted, '"bad\\377name.txt"\n"caf\\303\\251.txt"\n');
    expect(readPathLists([quoted])).toEqual(['"bad\\377name.txt"', "café.txt"]);
  });

  it("decodes git's whole-path quoting across a separator", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-pathlist-"));
    const quoted = join(dir, "quoted-dir.txt");
    // git quotes the whole path at once, so the quotes wrap the separator too.
    writeFileSync(quoted, '"d\\303\\266/file.txt"\n');
    expect(readPathLists([quoted])).toEqual(["dö/file.txt"]);

    // An embedded quote is escaped inside the one quoted path.
    writeFileSync(quoted, '"a\\"b/file.txt"\n');
    expect(readPathLists([quoted])).toEqual(['a"b/file.txt']);
  });

  it("keeps a literal astral character in a quoted line", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-pathlist-"));
    const quoted = join(dir, "quoted-astral.txt");
    // git -c core.quotePath=false leaves the emoji literal and escapes the
    // backslash of the name, so the line mixes a surrogate pair with an escape.
    writeFileSync(quoted, '"😀\\\\mix.txt"\n');
    expect(readPathLists([quoted])).toEqual(["😀\\mix.txt"]);
  });

  it("keeps a NUL-separated entry literal, as git -z emits it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-pathlist-"));
    const raw = join(dir, "raw-literal.bin");
    writeFileSync(raw, Buffer.from('"caf\\303\\251.txt"\0', "utf8"));
    expect(readPathLists([raw])).toEqual(['"caf\\303\\251.txt"']);
  });

  it("does not treat a per-component display form as one quoted path", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-pathlist-"));
    const quoted = join(dir, "display-form.txt");
    writeFileSync(quoted, '"bad\\377"/"worse\\376"\n');
    expect(readPathLists([quoted])).toEqual(['"bad\\377"/"worse\\376"']);
  });

  it("reports an unreadable list instead of silently contributing nothing", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "ctxpack-pathlist-")), "missing.txt");
    expect(() => readPathLists([missing])).toThrow(/cannot read files-from/);
    expect(() => readPathLists([missing])).toThrow(missing);
  });

  it("adds context when stdin cannot be read", () => {
    expect(() =>
      readPathLists(["-"], {
        readStdin: () => {
          throw new Error("boom");
        },
      }),
    ).toThrow(/cannot read files-from -: boom/);
  });
});

describe("combinePathFilters", () => {
  const git = ["a.ts", "b.ts", "src/c.ts"];
  const listed = ["c.ts", "b.ts", "d.ts"];

  it("passes a single source through unchanged", () => {
    expect(combinePathFilters(undefined, undefined)).toBeUndefined();
    expect(combinePathFilters(git, undefined)).toEqual(git);
    expect(combinePathFilters(undefined, listed)).toEqual(listed);
  });

  it("intersects two sources, keeping the git order", () => {
    expect(combinePathFilters(git, listed)).toEqual(["b.ts"]);
  });

  it("keeps nothing when either side is an empty filter", () => {
    expect(combinePathFilters(git, [])).toEqual([]);
    expect(combinePathFilters([], listed)).toEqual([]);
    expect(combinePathFilters([], [])).toEqual([]);
  });

  it("compares normalized paths on both sides", () => {
    expect(combinePathFilters(["./a.ts"], ["a.ts"])).toEqual(["./a.ts"]);
    expect(combinePathFilters(["a.ts"], ["./a.ts"])).toEqual(["a.ts"]);
  });
});

describe("listed path forms", () => {
  // mulberry32: the same generator the fuzz tests use, so a failure prints a
  // reproducible seed instead of depending on Math.random.
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("decodes an unquoted entry to the walker's display form for every random path", () => {
    const rand = mulberry32(17);
    for (let round = 0; round < 1000; round += 1) {
      const parts = Array.from({ length: 1 + Math.floor(rand() * 3) }, () =>
        Buffer.from(Array.from({ length: Math.floor(rand() * 8) }, () => Math.floor(rand() * 256))),
      );
      const path = Buffer.concat(parts.flatMap((part, index) => (index === 0 ? [part] : [Buffer.from("/"), part])));
      const where = `path=${path.toString("hex")}`;
      // A raw list entry (git -z) and a whole-line entry are both the display
      // form of the same bytes - the property that makes a raw and a quoted
      // list address the same files.
      expect(listedPathEntry(path), where).toBe(displayPathBytes(path));
      expect(listedPathLine(path), where).toBe(displayPathBytes(path));
    }
  });

  it("turns git's raw -z output and its quoted output into the same entries", () => {
    // Names from every family git quotes: spaces, non-ASCII, emoji, embedded
    // quotes and backslashes, newlines, control characters, and bytes that are
    // not valid UTF-8.
    const names: Buffer[] = [
      Buffer.from("plain.txt"),
      Buffer.from("with space.txt"),
      Buffer.from("é.txt"),
      Buffer.from("日本語.md"),
      Buffer.from("😀.txt"),
      Buffer.from("quote\"name.txt"),
      Buffer.from("back\\slash.txt"),
      Buffer.from("new\nline.txt"),
      Buffer.from("tab\tname.txt"),
      Buffer.from("ctrl\u0001name.txt"),
      Buffer.from("caf\xe9.txt", "latin1"),
      Buffer.from("bad\xff\xfe.txt", "latin1"),
      Buffer.from("\"quoted\".txt"),
    ];
    const root = mkdtempSync(join(tmpdir(), "ctxpack-quoted-"));
    execFileSync("git", ["-C", root, "init", "-q"]);
    mkdirSync(join(root, "dir"), { recursive: true });
    for (const name of names) {
      writeFileSync(Buffer.concat([Buffer.from(`${root}/dir/`), name]), "x\n");
    }
    execFileSync("git", ["-C", root, "add", "-A"]);

    const rawList = join(root, "raw.list");
    writeFileSync(rawList, execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "buffer" }));
    const quotedList = join(root, "quoted.list");
    writeFileSync(quotedList, execFileSync("git", ["-C", root, "ls-files"], { encoding: "buffer" }));

    const raw = readPathLists([rawList]).sort();
    const quoted = readPathLists([quotedList]).sort();
    expect(quoted).toEqual(raw);
    expect(raw).toHaveLength(names.length);
  });
});
