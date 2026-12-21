# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.11.23] - 2026-12-21

A secret-pattern patch. Temporary AWS access keys and OpenRouter and Perplexity API keys are redacted like the credential families already covered.

Related: [#277 - fix(secrets): cover temporary AWS keys and OpenRouter/Perplexity tokens](https://github.com/KodYazicam/ctxpack/pull/277).

### Fixed

- The AWS access-key pattern only knew the `AKIA` prefix of a long-lived IAM key, so STS temporary credentials (`ASIA…`, and the other documented type prefixes) were packed in clear text unless they sat in a secret-named assignment. The pattern now matches the full prefix set while keeping the 4-character prefix + 16 uppercase alphanumerics shape.
- OpenRouter (`sk-or-v1-…`) and Perplexity (`pplx-…`) keys had no pattern: the OpenAI rule stops at the hyphen after `sk-`, so an OpenRouter key was missed entirely. Golden positives pin all three formats.
  ([#277](https://github.com/KodYazicam/ctxpack/pull/277))

## [1.11.22] - 2026-12-21

An XML path-attribute patch. A literal backslash in a packed path is escaped in the XML `path` attribute, so the `\uXXXX` display form for a character XML cannot carry stays unambiguous.

Related: [#273 - fix(xml): escape a backslash in a path attribute so the display form is unambiguous](https://github.com/KodYazicam/ctxpack/pull/273).

### Fixed

- `escapeXmlAttribute` wrote a character XML 1.0 cannot represent as `\uXXXX` but left a literal backslash untouched: a file named with the text `\u0001` and a file named with the character U+0001 shared one `path` attribute, so a reader could not tell the two apart - the exact ambiguity the display form exists to remove. A backslash is now written as `\\` first, so a reader decodes `\\` as one backslash and `\uXXXX` as an unrepresentable character.
  ([#273](https://github.com/KodYazicam/ctxpack/pull/273))

## [1.11.21] - 2026-12-20

An ignore-scope patch. An in-tree `.gitignore` is read only when it is a regular file, like git's `O_NOFOLLOW` open, so a checked-out repository can no longer steer the pack with a symlink to a file outside it.

Related: [#269 - fix(gitignore): read only regular in-tree ignore files](https://github.com/KodYazicam/ctxpack/pull/269).

### Fixed

- The root, nested, and ancestor `.gitignore` loaders read the file through a symbolic link. A symlink is a tracked file, so a repository could be cloned with `.gitignore -> ../../some-file`: the pack then depended on a file outside the root - exactly what the walker refuses for git's global `core.excludesFile` - and a link to a huge file made the read unbounded. Git opens an in-tree ignore file with `O_NOFOLLOW`, so a link, even one that points inside the tree, contributes no rules; only a regular file is read now. A FIFO or device named `.gitignore` is skipped as well (git would block on it), while a hard link stays a regular file and is read. `.git/info/exclude` keeps its behaviour: it is not part of the working tree, and git does follow a symlink there.
  ([#269](https://github.com/KodYazicam/ctxpack/pull/269), closes
  [#268](https://github.com/KodYazicam/ctxpack/issues/268))

## [1.11.20] - 2026-12-20

An output-path patch. An `--out` or `--summary` that names a directory is rejected before anything is packed or written, in a single pack and in a split series alike, instead of writing the parts beside the directory or failing after they exist.

Related: [#267 - fix(cli): reject an --out or --summary that names a directory](https://github.com/KodYazicam/ctxpack/pull/267).

### Fixed

- The CLI rejected an output that ends with a path separator, but `-o .` names the same directory without one. A split derives its part names from `--out`, so `-o .` wrote `..1` beside the directory (`-o ..` wrote `...1`, `-o /` wrote `/.1`), while a single-file run with the same path failed with `EISDIR` at the write. A `--summary` that is a directory was only discovered after the pack: every part of a split series existed before the run failed. Both flags now reject an existing directory before the pack. The check follows a link exactly like the write - a link to a directory is rejected too - while a dangling link stays allowed, because the write creates its target.
  ([#267](https://github.com/KodYazicam/ctxpack/pull/267), closes
  [#266](https://github.com/KodYazicam/ctxpack/issues/266))

## [1.11.19] - 2026-12-20

A path-resolution patch. A path that steps back over a missing component with `..` resumes resolving links after it, like the kernel, so two spellings of one not-yet-existing output can no longer slip past the `--out` / `--summary` collision check.

Related: [#265 - fix(samefile): resume resolution after .. steps back over a missing component](https://github.com/KodYazicam/ctxpack/pull/265).

### Fixed

- `canonicalPath()` stopped resolving at the first missing component and folded the rest of the path lexically, applying `..` to the resolved head. But `..` can step back onto an existing directory, and a link after it is followed by the kernel (and `realpath -m`): `missing/../link/x.md` with `link -> real` names `real/x.md`, while the resolver returned `link/x.md`. `sameFile()` is the guard that keeps `--out` and `--summary` apart: neither file exists yet, so the inode fallback cannot help, and the summary could silently replace the pack output. The walker's skip list for a previous output had the same blind spot.
  ([#265](https://github.com/KodYazicam/ctxpack/pull/265), closes
  [#264](https://github.com/KodYazicam/ctxpack/issues/264))

## [1.11.18] - 2026-12-20

A symlink-scope patch. A link that points into `.git` is skipped like the directory itself, so git's own storage - including the local git config - can no longer be packed through a tracked `link -> .git`.

Related: [#263 - fix(walk): never follow a symlink into .git](https://github.com/KodYazicam/ctxpack/pull/263).

### Fixed

- The walk skips an entry named `.git`, but a symlink is judged by its target, not by its name: `link -> .git`, `link -> .git/hooks`, and a file link to `.git/config` were followed, so a repository carrying such a link packed git's own storage (the local config with its remote URLs and credentials, hook samples, objects) under the link name. A resolved target below the root with a `.git` component is now skipped for directory and file links alike. The check is relative to the packed root, so an explicit `ctxpack .git` still packs what the user asked for.
  ([#263](https://github.com/KodYazicam/ctxpack/pull/263), closes
  [#262](https://github.com/KodYazicam/ctxpack/issues/262))

## [1.11.17] - 2026-12-20

A root-guard patch. A link target that steps through a symlink and then `..` is resolved like the kernel does, so a file outside the packed root can no longer be packed as if it were inside.

Related: [#260 - fix(walk): resolve a link target .. after a link like the kernel](https://github.com/KodYazicam/ctxpack/pull/260).

### Fixed

- `linkTargetPath()` joined the link target to the already-resolved directory and then normalized it lexically, before any link on the way was followed. With `sub/link -> outside/deep`, the target `sub/link/../x` was read as `sub/x`: the `isWithin()` root guard accepted it and the content of `outside/x` was packed as `a.txt`. The same wrong path fed the `seen` set, the secret-file denylist (`realPath`), and the output skip list, so a link could also pack an `--out` or a `.env` it does not really name. The longest existing prefix is now resolved by the kernel (the native `realpath`, Buffer in and out) and only the non-existent tail is folded lexically, where nothing exists to be a link.
  ([#260](https://github.com/KodYazicam/ctxpack/pull/260), closes
  [#259](https://github.com/KodYazicam/ctxpack/issues/259))

## [1.11.16] - 2026-12-20

A path-resolution patch. A path that steps through a symlink and then `..` is resolved like the kernel does, so an output spelled `link/../out.md` is recognized as the file it names.

Related: [#258 - fix(samefile): resolve .. after a symlink like the kernel](https://github.com/KodYazicam/ctxpack/pull/258).

### Fixed

- `canonicalPath()` called `resolve()` first, which collapses `..` lexically before any link on the way is followed. With `link -> real/deep`, `link/../x` names `real/x` for the kernel (and for `realpath -m`), but the resolver returned `x`: an output spelled `ctxpack . -o link/../out.md` was packed into itself, and the `--out` / `--summary` collision check could compare the wrong pair. The path is now resolved component by component, and `..` is applied to the resolved head. The walker uses the same resolver instead of its own copy.
  ([#258](https://github.com/KodYazicam/ctxpack/pull/258), closes
  [#257](https://github.com/KodYazicam/ctxpack/issues/257))

## [1.11.15] - 2026-12-20

An assignment-operator patch. A secret in a Make or Go assignment (`API_KEY :=`, `TOKEN ?=`, `VAR ::=`) is redacted like one after `=`, instead of being packed in clear text.

Related: [#256 - fix(secrets): accept a compound assignment separator](https://github.com/KodYazicam/ctxpack/pull/256).

### Fixed

- Every secret pattern matched the assignment separator as a single `[:=]`, so a compound operator was read as no assignment at all: a Makefile variable (`API_KEY := ...`, `TOKEN ?= ...`, `VAR ::= ...`) and a Go short declaration (`password := "..."`) stayed in the output while the same line with `=` was redacted. The AWS secret-access-key pattern had the same separator. It is now one shared fragment that also accepts `:=`, `::=`, and `?=`; the value rules are unchanged, so an expression (`password := getPassword()`) and a placeholder (`API_KEY := "changeme"`) are still left alone.
  ([#256](https://github.com/KodYazicam/ctxpack/pull/256), closes
  [#255](https://github.com/KodYazicam/ctxpack/issues/255))

## [1.11.14] - 2026-12-20

A limits patch. The walk and the tree renderer no longer recurse once per level, and list-sized input is no longer spread into a call, so a repository nested thousands of levels deep or a generated ignore file with hundreds of thousands of lines packs normally.

Related: [#254 - fix(walk): handle a path tree and ignore lists larger than the call stack](https://github.com/KodYazicam/ctxpack/pull/254).

### Fixed

- `walkFiles()` recursed once per directory level and `buildTree()` once per path component. A path can be thousands of components deep (Linux allows 4096 bytes, and a repository may carry such a tree), and at that depth Node threw `RangeError: Maximum call stack size exceeded`: a valid repository could not be packed. Both now keep their frames on an explicit stack, with the walk order and the rendered tree unchanged.
  ([#254](https://github.com/KodYazicam/ctxpack/pull/254), closes
  [#252](https://github.com/KodYazicam/ctxpack/issues/252))
- `loadIgnoreRules()` and the CLI's `readIgnoreFiles()` spread a whole ignore file into `push()`, and `formatStats()` spread a list into `Math.max()`. The engine caps call arguments (about 107k), so a generated `.gitignore`, a huge `--ignore-file`, or a stats report with very many extensions threw `RangeError` before any work was done. They append in a loop and reduce now.
  ([#254](https://github.com/KodYazicam/ctxpack/pull/254), closes
  [#253](https://github.com/KodYazicam/ctxpack/issues/253))

## [1.11.13] - 2026-12-20

A stale-part safety patch. A part-like name is only read when it is a regular file, so a FIFO or a link to a device can no longer hang the run.

Related: [#251 - fix(cli): only read a regular file as a stale split part](https://github.com/KodYazicam/ctxpack/pull/251).

### Fixed

- The stale-part scan matched part-like names in the output directory and read every match with `readFileSync()`. A FIFO named `context.2.md` blocks the read forever, and a symlink to an endless device (`/dev/zero`) never reaches EOF; git tracks symlinks, so a cloned repository can carry one, and the action's default output name is `ctxpack.md`. Stale parts are computed on every run with `--out`, so even a single-file pack hung before packing anything. A candidate is now checked with `lstat()` first: only a regular file is read, and a link, FIFO, device, or directory is neither read nor deleted, even when a link's target is a genuine part.
  ([#251](https://github.com/KodYazicam/ctxpack/pull/251), closes
  [#250](https://github.com/KodYazicam/ctxpack/issues/250))

## [1.11.12] - 2026-12-20

A path-list decoding patch. A quoted name is decoded by code point, so a literal astral character survives and `--files-from` still finds the file.

Related: [#249 - fix(escape): keep a literal astral character whole when unquoting a path](https://github.com/KodYazicam/ctxpack/pull/249).

### Fixed

- `unquotePathBytes()` walked a quoted name by UTF-16 code unit and encoded each half on its own, so a literal astral character (an emoji, a musical symbol) became two U+FFFD. `git -c core.quotePath=false ls-files` leaves non-ASCII text literal inside the quotes it adds for a special character, so a file named `😀\mix.txt` was listed as `"😀\\mix.txt"` and decoded to `��\mix.txt`, which matches no file: `--files-from` silently packed nothing for it. The decoder now consumes whole code points, and the same helper covers an unknown escape whose character is astral. BMP text was already correct.
  ([#249](https://github.com/KodYazicam/ctxpack/pull/249), closes
  [#248](https://github.com/KodYazicam/ctxpack/issues/248))

## [1.11.11] - 2026-12-19

An XML path patch. A character XML 1.0 cannot carry is shown in the display form instead of being dropped, so two files never share one path attribute.

Related: [#247 - fix(pack): keep an XML-unrepresentable path character as display text](https://github.com/KodYazicam/ctxpack/pull/247).

### Fixed

- The `<file path="…">` attribute dropped every character XML 1.0 cannot represent at all (C0 controls except tab, LF, and CR; U+FFFE; U+FFFF), so `a\u0001b.txt` and `ab.txt` both rendered as `path="ab.txt"` and a consumer could not tell them apart. Tab and newline already survived as character references; the rest now use the same `\uXXXX` display form markdown shows, so the attribute stays an unambiguous identifier. File content is unchanged: it still drops what XML cannot carry.
  ([#247](https://github.com/KodYazicam/ctxpack/pull/247), closes
  [#246](https://github.com/KodYazicam/ctxpack/issues/246))

## [1.11.10] - 2026-12-19

A secret-redaction patch. A Tailscale key is matched by its documented two-segment shape, so a real key is redacted whole instead of missed or cut at the dash.

Related: [#245 - fix(secrets): match a Tailscale key by its documented two-segment shape](https://github.com/KodYazicam/ctxpack/pull/245).

### Fixed

- The Tailscale pattern expected one alphanumeric segment after the key type, but a key is `tskey-<type>-<identifier>-<secret>` (Tailscale's docs example: `tskey-api-abcDEF1CNTRL-091234567890ABCDEF`; secretlint and TruffleHog match the same structure). A real key whose identifier is shorter than 20 characters was not redacted at all, and one with a 20+ character identifier was half-redacted: the match stopped at the dash, the secret segment stayed in the output, and the run still reported a redaction. Both body segments are bounded now, and the second is optional so a legacy single-segment key stays covered.
  ([#245](https://github.com/KodYazicam/ctxpack/pull/245), closes
  [#244](https://github.com/KodYazicam/ctxpack/issues/244))

## [1.11.9] - 2026-12-19

An ignore-file byte patch. An ignore line that is not valid UTF-8 is matched as raw bytes, so it hides the file it names exactly like git.

Related: [#243 - fix(gitignore): match ignore lines as raw bytes](https://github.com/KodYazicam/ctxpack/pull/243).

### Fixed

- Every ignore file was decoded as UTF-8 text, so a line holding a byte that is not valid UTF-8 (a Latin-1 encoded name, say) became U+FFFD and could never match the same raw bytes in a file name. Git matches byte for byte and ignored the file; ctxpack packed it. Lines are kept as raw bytes and compiled from them, and a diagnostic shows such a pattern in the path display form. This affected `.gitignore`, nested `.gitignore`, `.git/info/exclude`, and `--ignore-file` / config `ignoreFiles`.
  ([#243](https://github.com/KodYazicam/ctxpack/pull/243), closes
  [#242](https://github.com/KodYazicam/ctxpack/issues/242))

## [1.11.8] - 2026-12-19

A secret-redaction patch. A quoted value is followed to its matching quote, so a secret that contains the other quote or an escaped quote is redacted as a whole instead of being missed or cut short.

Related: [#241 - fix(secrets): redact a quoted value that contains a quote or an escape](https://github.com/KodYazicam/ctxpack/pull/241).

### Fixed

- The quoted-value patterns stopped at the first quote of any kind. A value containing the other quote (`password = "it's…"`, `dbPassword: "it's…"`) matched nothing, so it was packed in clear; a value containing an escaped closing quote (`password: "abcdefgh\"ijkl"`) matched only up to the escape, so the head was redacted and the tail stayed in the output while the run reported a redaction. The value now runs to the first unescaped matching quote (an escape is consumed as a pair and never crosses a line), and the unquoted patterns also accept quote characters inside a value (`KEY=ab'cd123456`).
  ([#241](https://github.com/KodYazicam/ctxpack/pull/241), closes
  [#240](https://github.com/KodYazicam/ctxpack/issues/240))

## [1.11.7] - 2026-12-19

A markdown-fence performance patch. The fence length is found in one pass, so a file that is one long backtick run no longer stalls the pack.

Related: [#239 - fix(pack): find the markdown fence length in one pass](https://github.com/KodYazicam/ctxpack/pull/239).

### Fixed

- `uniqueFence()` grew the candidate fence one backtick at a time and re-searched the whole content for it, which is quadratic on a run of one repeated character: a 200 KB file of backticks (the default `--max-file-bytes`) took about 26 seconds to pack, and the cost roughly quadrupled when the run doubled. One scan now finds the longest run and the fence is one backtick longer, so the same file packs in milliseconds. A generated or hostile file can easily be a long run of a single character, so packing it should not stall.
  ([#239](https://github.com/KodYazicam/ctxpack/pull/239), closes
  [#238](https://github.com/KodYazicam/ctxpack/issues/238))

## [1.11.6] - 2026-12-19

A symlink-dedupe patch. A link target that is not valid UTF-8 is resolved by its raw bytes, so a directory reachable both directly and through the link is packed once.

Related: [#237 - fix(walk): resolve a link target as raw bytes so a directory is packed once](https://github.com/KodYazicam/ctxpack/pull/237).

### Fixed

- A directory whose name is not valid UTF-8 was packed twice when a symlink pointed at it. `realpathSync(link)` decodes the target to a lossy string and fails, and the fallback read the link target as a string too, so the walker's `seen` set held two keys for one directory. The target is now read as raw bytes and only converted to a string when the normalized result is valid UTF-8, so the second visit is recognized as a duplicate and reported as a `seen` skip under `--verbose`.
  ([#237](https://github.com/KodYazicam/ctxpack/pull/237), closes
  [#236](https://github.com/KodYazicam/ctxpack/issues/236))

## [1.11.5] - 2026-12-19

A secret-redaction patch. camelCase key names are redacted like their snake_case counterparts, so `accessToken` and `dbPassword` no longer leak their values into a pack.

Related: [#235 - fix(secrets): redact camelCase keys such as accessToken and dbPassword](https://github.com/KodYazicam/ctxpack/pull/235).

### Fixed

- The generic assignment patterns required a non-letter boundary around the sensitive word, which a camelCase key never has, so `accessToken: "…"`, `dbPassword = "…"`, `clientSecret`, and `stripeApiKey` were packed unredacted. A case-sensitive pattern for the `Password`/`Passwd`/`Secret`/`Token`/`ApiKey` suffixes now covers both the quoted and the unquoted form, in code and in YAML. Count and cursor names that end in a suffix (`maxToken`, `nextPageToken`, `pageToken`) are deliberately left alone, and so is a name where the suffix is not at the end (`passwordHash`, `tokenCount`).
  ([#235](https://github.com/KodYazicam/ctxpack/pull/235), closes
  [#234](https://github.com/KodYazicam/ctxpack/issues/234))

## [1.11.4] - 2026-12-19

A split-series naming patch. The stale-part cleanup matches exactly the names a split writes, so a zero-padded archive is kept, and a trailing separator in `--out` or `--summary` is rejected instead of writing hidden parts.

Related: [#233 - fix(cli): match stale parts by the exact name a split writes](https://github.com/KodYazicam/ctxpack/pull/233).

### Fixed

- The stale-part pattern accepted `context.01.md` even though no run ever writes a padded index. The file was recognized as ctxpack output by its shape and deleted on the next split run. The pattern now matches exactly the canonical decimal name `partPath()` writes, so an archived part under a padded name is kept.
  ([#233](https://github.com/KodYazicam/ctxpack/pull/233), closes
  [#232](https://github.com/KodYazicam/ctxpack/issues/232))
- `--out` or `--summary` ending in a path separator (a shell completion of a directory adds one) made the writer and the cleanup disagree: a split wrote hidden `dir/.1`, `dir/.2`, … while the cleanup searched for `dir.1` in the parent, so those parts could never be recognized again. A trailing separator is now rejected before the pack is computed or written, since an output names a file.

## [1.11.3] - 2026-12-19

An output-safety patch. A split part is written only over a file that is already a ctxpack part, so a numbered user file is no longer packed and then silently replaced.

Related: [#231 - fix(cli): refuse to overwrite a non-ctxpack file as a split part](https://github.com/KodYazicam/ctxpack/pull/231).

### Fixed

- A `--split-tokens` part (`context.1.md`, …) is a derived name, but the write replaced whatever was there. A user file with that name was packed as source and then overwritten by the part while the run reported success. Every part target is now checked before the first write: it may be absent or a recognizable ctxpack part from a previous run (the same shape check the stale-part cleanup uses); a user file, a directory, a fifo, or a foreign or dangling symlink is refused with a message naming it. `--out` and `--summary` keep their explicit-path behavior, and hard links are still rejected first.
  ([#231](https://github.com/KodYazicam/ctxpack/pull/231), closes
  [#230](https://github.com/KodYazicam/ctxpack/issues/230))

## [1.11.2] - 2026-12-19

An output-safety patch. An output file that is a hard link is rejected before anything is written, so a pack can no longer replace another name's content.

Related: [#229 - fix(cli): refuse an output that is a hard link to another file](https://github.com/KodYazicam/ctxpack/pull/229).

### Fixed

- `--out`, `--summary`, and split part paths are checked for extra hard links before the first write. `writeFileSync` truncates the shared inode, so writing one name silently replaced the content of every other name - a source file in the packed tree, the config, or a copy the user kept - while the run reported success. `realpath` cannot unify hard links (there is no canonical name), so the walker's path-based output exclusion never saw them. A regular file with more than one link is now rejected with a clear message; a symlinked output is still written through to its target, which is unambiguous.
  ([#229](https://github.com/KodYazicam/ctxpack/pull/229), closes
  [#228](https://github.com/KodYazicam/ctxpack/issues/228))

## [1.11.1] - 2026-12-19

A path-list patch. `--files-from` now decodes git's whole-path quoting, so a file under a non-ASCII directory is packed.

Related: [#227 - fix(pathlist): decode git's whole-path quoting before splitting on a separator](https://github.com/KodYazicam/ctxpack/pull/227).

### Fixed

- `--files-from` matches a file under a directory whose name git quotes. `git ls-files` quotes a whole path as one unit (`"d\303\266/file.txt"`), but the entry was split on `/` before unquoting, so a quoted directory followed by a separator was never decoded and the file was silently skipped. A fully quoted entry is now decoded as a whole; a per-component display form and a literal quoted name keep their meaning, and a NUL-separated (`-z`) entry is never unquoted because git does not quote it.
  ([#227](https://github.com/KodYazicam/ctxpack/pull/227), closes
  [#226](https://github.com/KodYazicam/ctxpack/issues/226))

## [1.11.0] - 2026-12-19

A byte-preserving path release. A file whose name is not valid UTF-8 is packed instead of skipped, and every path surface can address it.

Related: [#225 - fix(walk): pack names that are not valid UTF-8 in a byte-preserving display form](https://github.com/KodYazicam/ctxpack/pull/225).

### Fixed

- A file name that is not valid UTF-8 no longer loses its content. On POSIX a name is an arbitrary byte string and git tracks it normally, but the UTF-8-decoded spelling could not open it, so the walker dropped it. The raw bytes are now kept for every filesystem call and the display form (git's C-style quoting, `"bad\377name.txt"`) is carried through the pack tree, markdown headings, XML attributes, JSON paths, the summary, stats, and SARIF. A directory with such a name is traversed too, and a symlink with one resolves through its already-resolved parent.
  ([#225](https://github.com/KodYazicam/ctxpack/pull/225), closes
  [#219](https://github.com/KodYazicam/ctxpack/issues/219))
- Ignore rules are matched against the raw bytes of such a name, exactly like git; the secret-file denylist, the stats extension, and a truncated file's diff digest judge the real bytes instead of the quoted spelling.
- `--files-from` reads the list as bytes: a raw NUL-separated list (`git ls-files -z`) and git's quoted lines address the same files. `--since` and `--changed` read git's raw path output too.

### Changed

- `FileEntry.absPath` and `PackedFile.sourcePath` are `string | Buffer`: a string cannot address a name that is not valid UTF-8. The `invalid-name` skip reason is removed because nothing is skipped for that reason anymore.

## [1.10.5] - 2026-12-19

An output-safety and xml-fidelity patch. The action hands its summary path to the CLI instead of copying over the pack, and an xml pack keeps a carriage return.

Related: [#222 - fix(action): pass the summary path to the CLI instead of copying over it](https://github.com/KodYazicam/ctxpack/pull/222), [#224 - fix(pack): keep a carriage return in xml content as a character reference](https://github.com/KodYazicam/ctxpack/pull/224).

### Fixed

- The composite action passes an explicit `summary` path to the CLI as `--summary` instead of writing a temp file and copying it afterwards. A summary that named the pack through a different spelling, a symlink, or a hard link was copied over it after a successful run; the CLI already rejects that collision (and one with a split part) by comparing the real files, creates the parent directory, and skips the summary from the pack.
  ([#222](https://github.com/KodYazicam/ctxpack/pull/222), closes
  [#221](https://github.com/KodYazicam/ctxpack/issues/221))
- An xml pack writes a carriage return as the character reference `&#13;`: a literal CR is normalized to LF by every XML parser, so a Windows source file lost its line endings while the json format kept them. Tab and newline stay literal in content and are still escaped in attributes.
  ([#224](https://github.com/KodYazicam/ctxpack/pull/224), closes
  [#223](https://github.com/KodYazicam/ctxpack/issues/223))

## [1.10.4] - 2026-12-19

A file-name reporting patch. A directory entry that is not valid UTF-8 is reported honestly instead of being called unreadable.

Related: [#220 - fix(walk): report a non-UTF-8 file name instead of calling it unreadable](https://github.com/KodYazicam/ctxpack/pull/220).

### Fixed

- A file or directory whose name is not valid UTF-8 is skipped as `invalid-name` and shown with git's C-style quoting (`"bad\377name.txt"`) instead of being dropped as `unreadable`: the name was decoded with U+FFFD, so the following `stat`/`open` failed on a spelling that does not exist, even though the file is readable. Valid names, including non-ASCII ones, are packed exactly as before. Such a name still cannot be addressed by the pack tree, `--files-from`, or the JSON output; that limitation is documented in the README.
  ([#220](https://github.com/KodYazicam/ctxpack/pull/220), refs
  [#219](https://github.com/KodYazicam/ctxpack/issues/219))

## [1.10.3] - 2026-12-19

A display-safety patch. Error messages now escape control characters like the reports already did, so a repository-controlled path or config key cannot drive the terminal.

Related: [#218 - fix(cli): escape control characters in error messages](https://github.com/KodYazicam/ctxpack/pull/218).

### Fixed

- A CLI error message escapes control characters before printing: a config key, an ignore-file name, a git stderr line, or an output path from the packed tree can no longer inject ANSI/OSC sequences into the terminal, forge an extra line, or reorder the displayed text. U+2028 and U+2029 are escaped with the rest of the display text too, since some terminals, editors, and renderers break the line on them.
  ([#218](https://github.com/KodYazicam/ctxpack/pull/218), closes
  [#217](https://github.com/KodYazicam/ctxpack/issues/217))

## [1.10.2] - 2026-12-18

A performance and budget-edge patch. Two scans that were quadratic on adversarial input stay linear, and a tight token budget no longer empties the pack while a smaller file would fit.

Related: [#215 - perf(tokens,secrets): keep chunking and scanning linear on one long line](https://github.com/KodYazicam/ctxpack/pull/215), [#216 - fix(pack): keep a fitting file when a tight budget trims the pack](https://github.com/KodYazicam/ctxpack/pull/216).

### Changed

- Token encoding and secret scanning stay linear on one enormous line: the chunker no longer rescans everything before a chunk that has no newline, and the run after a sensitive key word is capped (far longer than a real key name). 20 MB of one line went from 27 s to 21 ms, and a 180 KB `password.password…` line from 27 s to 64 ms.
  ([#215](https://github.com/KodYazicam/ctxpack/pull/215))

### Fixed

- A tight token budget no longer returns an empty pack when a smaller dropped file fits: when the trim keeps nothing, the best ranked dropped file that fits on its own is kept.
  ([#216](https://github.com/KodYazicam/ctxpack/pull/216))

## [1.10.1] - 2026-12-17

A diff and display-safety patch. Five fixes close the gaps found in review: `ctxpack diff` no longer packs the JSON pack that lives inside the directory it compares, `--out` and `--summary` are compared as real files instead of spellings, a stale split part is recognized by its document shape instead of a substring, and display text escapes the C1 and bidi controls so a hostile file name cannot drive a terminal or display as a different name (Trojan Source).

Related: [#214 - fix(escape): escape bidi controls in display text](https://github.com/KodYazicam/ctxpack/pull/214), [#212 - fix(diff): do not pack the JSON pack a directory is compared with](https://github.com/KodYazicam/ctxpack/pull/212), [#210 - fix(escape): escape C1 controls in display text](https://github.com/KodYazicam/ctxpack/pull/210), [#208 - fix(cli): recognize a stale split part by its document shape](https://github.com/KodYazicam/ctxpack/pull/208), [#206 - fix(cli): compare --out and --summary as files, not spellings](https://github.com/KodYazicam/ctxpack/pull/206).

### Fixed

- Display text escapes the Unicode bidi controls (`U+202E` and the rest of
  the Bidi_Control set), so a crafted file name cannot display as a
  different name in a terminal, an editor, or a chat window (Trojan Source,
  `CVE-2021-42574`).
  ([#214](https://github.com/KodYazicam/ctxpack/pull/214), closes
  [#213](https://github.com/KodYazicam/ctxpack/issues/213))
- A JSON pack that lives inside the directory it is compared with is no
  longer packed into that side: `ctxpack diff . pack.json` reports no
  changes instead of a phantom removed file and a skewed token delta
  (two directories are still compared as before).
  ([#212](https://github.com/KodYazicam/ctxpack/pull/212), closes
  [#211](https://github.com/KodYazicam/ctxpack/issues/211))
- Display text escapes the C1 controls (`U+0080–U+009F`) as well as C0 and
  DEL: a file name or secret snippet carrying `U+009B` (CSI) or `U+009D`
  (OSC) cannot drive a terminal that acts on UTF-8 encoded C1.
  ([#210](https://github.com/KodYazicam/ctxpack/pull/210), closes
  [#209](https://github.com/KodYazicam/ctxpack/issues/209))
- `--out` and `--summary` are compared as real files, not as spellings: a
  symlink (dangling or not) or a hard link that makes them one file is
  rejected before anything is written, instead of the summary silently
  replacing the pack. The same check covers a `--summary` that links to one
  of the `--split-tokens` parts.
  ([#206](https://github.com/KodYazicam/ctxpack/pull/206), closes
  [#205](https://github.com/KodYazicam/ctxpack/issues/205))
- A stale split part is recognized by its document shape (a top-level JSON
  `generator`, the XML root attribute, or the markdown heading/attribution
  pair), not by a substring anywhere in the file: a user file that merely
  mentions ctxpack is no longer deleted after a smaller split run.
  ([#208](https://github.com/KodYazicam/ctxpack/pull/208), closes
  [#207](https://github.com/KodYazicam/ctxpack/issues/207))

## [1.10.0] - 2026-12-17

A ranking and report-safety minor. Priority ranking now recognizes the dependency manifests, build configuration, and source extensions of every common ecosystem instead of only four manifests, and three report fixes make a hostile repository inert: line-oriented reports and secret snippets escape control characters, and an unreadable root directory is a hard error instead of a valid-looking empty pack.

Related: [#198 - fix(cli): escape control characters in line-oriented reports](https://github.com/KodYazicam/ctxpack/pull/198), [#202 - feat(pack): rank the manifests, build files, and source of every ecosystem](https://github.com/KodYazicam/ctxpack/pull/202), [#203 - fix(secrets): escape control characters in reported snippets](https://github.com/KodYazicam/ctxpack/pull/203), [#204 - fix(walk): fail when the root directory cannot be read](https://github.com/KodYazicam/ctxpack/pull/204).

### Added

- Ranking recognizes the dependency manifests, build configuration, and source
  extensions of every common ecosystem, not only the four original manifests:
  `pom.xml`, `Gemfile`, `composer.json`, `*.csproj`, `Package.swift`,
  `pubspec.yaml`, `mix.exs`, `build.gradle`, `Makefile`, `Dockerfile`,
  `tsconfig.json`, and dozens of source languages now rank where they belong.
  ([#202](https://github.com/KodYazicam/ctxpack/pull/202), closes
  [#199](https://github.com/KodYazicam/ctxpack/issues/199))

### Fixed

- An unreadable root directory is an error instead of an empty pack:
  `walkFiles()` throws (`cannot read root directory: …`) where it used to
  return no files, so the CLI exits `1` instead of writing an empty context.
  An unreadable subdirectory is still skipped and reported as `unreadable`.
  ([#204](https://github.com/KodYazicam/ctxpack/pull/204), closes
  [#201](https://github.com/KodYazicam/ctxpack/issues/201))
- Secret-report snippets escape control characters (`\n`, `\t`, `\u001b`) like
  displayed paths, so a scanned repository cannot send ANSI escapes to the
  terminal that prints the report.
  ([#203](https://github.com/KodYazicam/ctxpack/pull/203), closes
  [#200](https://github.com/KodYazicam/ctxpack/issues/200))
- Line-oriented text reports escape control characters the same way:
  `--verbose` keep/drop/skip lines, the `secrets` hit list, `stats`, and
  `diff` print a path with a newline or tab as `\n` / `\t`, so one entry is
  one line and a repository cannot forge extra lines in a CI log.
  ([#198](https://github.com/KodYazicam/ctxpack/pull/198), closes
  [#197](https://github.com/KodYazicam/ctxpack/issues/197))

## [1.9.0] - 2026-12-17

A walker and redaction minor. `--verbose` now explains why every path was
skipped, a truncated file ends on a complete line when a newline is cheap to
keep, and three output fixes close gaps found in review: control characters in
a name can no longer break the repository tree, the `--header` text is
redacted and counted like file content, and an unquoted secret assignment is
caught wherever it appears on the line. The MCP protocol test no longer
depends on the optional `tiktoken` encoder.

Related: [#186 - fix(pack): redact secrets in the header](https://github.com/KodYazicam/ctxpack/pull/186), [#188 - feat(walk): report why each path was skipped](https://github.com/KodYazicam/ctxpack/pull/188), [#190 - fix(walk): escape control characters in the tree](https://github.com/KodYazicam/ctxpack/pull/190), [#192 - feat(walk): end a truncated file on a complete line](https://github.com/KodYazicam/ctxpack/pull/192), [#194 - fix(mcp): don't assume the optional tiktoken encoder in the protocol test](https://github.com/KodYazicam/ctxpack/pull/194), [#196 - fix(secrets): redact an unquoted assignment that is not at the end of the line](https://github.com/KodYazicam/ctxpack/pull/196).

### Added

- `--verbose` now reports every skipped path with a reason: ignored by a
  pattern, secret file, binary, filtered by `--include` / `--files-from`,
  output path, unreadable, outside the root, or a dangling/looping symlink.
  A pruned directory is one line, not one per descendant, and the library
  exposes the same information through the `onSkip` option of `walkFiles()`
  and `pack()`.
  ([#188](https://github.com/KodYazicam/ctxpack/pull/188), closes
  [#187](https://github.com/KodYazicam/ctxpack/issues/187))

### Changed

- A truncated file ends on a complete line when a newline falls in the second
  half of `--max-file-bytes`, instead of always cutting mid-line. A
  single-line file (a minified bundle) keeps the byte-boundary cut, so the
  limit still keeps almost all of its bytes.
  ([#192](https://github.com/KodYazicam/ctxpack/pull/192), closes
  [#191](https://github.com/KodYazicam/ctxpack/issues/191))

### Fixed

- An unquoted secret assignment is redacted wherever it appears on the line,
  not only at the end: `API_KEY=… docker run`, `TOKEN=… && deploy`, and
  `PASSWORD=… // comment` are covered like their quoted forms, and
  `--fail-on-secrets` now sees them. A value followed by `(`
  (`password=getPassword()`) is still left alone.
  ([#196](https://github.com/KodYazicam/ctxpack/pull/196), closes
  [#195](https://github.com/KodYazicam/ctxpack/issues/195))
- The repository tree escapes control characters in file and directory
  names (`\n`, `\t`, …), so a path with a newline stays one line instead of
  breaking the tree into fake entries. Markdown headings already escaped
  them; the tree (and therefore every format that embeds it) now does too.
  ([#190](https://github.com/KodYazicam/ctxpack/pull/190), closes
  [#189](https://github.com/KodYazicam/ctxpack/issues/189))
- The `--header` text is redacted like file content: a secret pasted into an
  instruction no longer reaches the output in any format, and it is reported
  to `--fail-on-secrets` and the MCP stats instead of bypassing them.
  `--no-redact` keeps the text but still reports the hit, and every split part
  redacts its own copy of the header.
  ([#186](https://github.com/KodYazicam/ctxpack/pull/186), closes
  [#185](https://github.com/KodYazicam/ctxpack/issues/185))

**Full changelog:** [v1.8.0...v1.9.0](https://github.com/KodYazicam/ctxpack/compare/v1.8.0...v1.9.0)

## [1.8.0] - 2026-12-17

A secrets and walker-correctness minor. Redaction now covers more credential
formats found in real repositories (HashiCorp Vault tokens, Azure SAS keys,
Discord webhook URLs, Slack session tokens), and four fixes align ignore
handling with git's own semantics, keep a previous split run's parts out of
the next pack, and let dash-prefixed values survive the composite action.

Related: [#176 - fix(gitignore): match git's bracket-expression semantics exactly](https://github.com/KodYazicam/ctxpack/pull/176), [#178 - fix(walk): read ancestor ignores like git's pruned walk](https://github.com/KodYazicam/ctxpack/pull/178), [#180 - fix(cli): never pack the parts of a previous split run](https://github.com/KodYazicam/ctxpack/pull/180), [#182 - fix(action): pass header and globs inline so dash values survive](https://github.com/KodYazicam/ctxpack/pull/182), [#184 - feat(secrets): cover Vault, Azure SAS, Discord webhooks, Slack sessions](https://github.com/KodYazicam/ctxpack/pull/184).

### Added

- Secret redaction covers HashiCorp Vault tokens (`hvs.`, `hvb.`, `hvr.`),
  Azure SAS keys (`SharedAccessKey=`), Discord webhook URLs, and Slack
  session tokens (`xoxc-`, `xoxd-`).
  ([#184](https://github.com/KodYazicam/ctxpack/pull/184), closes
  [#183](https://github.com/KodYazicam/ctxpack/issues/183))

### Fixed

- The composite action passes `header` and glob inputs in the
  `--flag=value` form, so a value that starts with `-` (a bullet-list
  header, a `-generated/**` glob) is no longer rejected as a missing value.
  ([#182](https://github.com/KodYazicam/ctxpack/pull/182), closes
  [#181](https://github.com/KodYazicam/ctxpack/issues/181))
- The numbered parts of a previous split run are never packed, even when the
  next run writes a single file: they are outputs, not source. A numbered file
  whose content is not ctxpack output is still packed.
  ([#180](https://github.com/KodYazicam/ctxpack/pull/180), closes
  [#179](https://github.com/KodYazicam/ctxpack/issues/179))
- Ancestor ignore files are read like git's pruned walk: a `.gitignore`
  below an ignored directory is never loaded, so it cannot re-include
  anything, and a negation that matches a leading directory (`!foo/`) keeps
  its subtree reachable.
  ([#178](https://github.com/KodYazicam/ctxpack/pull/178), closes
  [#177](https://github.com/KodYazicam/ctxpack/issues/177))
- Ignore patterns are evaluated with git's own bracket-expression rules:
  a reversed range (`[z-a]`) matches only its start, a range end is consumed
  and is not a member on its own, `prev_ch` resets after a range or a POSIX
  class, a `[` that does not open a valid `[:name:]` is a literal member, and
  a dangling escape aborts the pattern instead of matching a backslash. A
  class named after an inherited object member (`[[:constructor:]]`) is now an
  unknown class instead of a crash.
  ([#176](https://github.com/KodYazicam/ctxpack/pull/176), closes
  [#175](https://github.com/KodYazicam/ctxpack/issues/175))

**Full changelog:** [v1.7.0...v1.8.0](https://github.com/KodYazicam/ctxpack/compare/v1.7.0...v1.8.0)

## [1.7.0] - 2026-12-16

A feature, performance, correctness, and security release. The composite
action can select a config file or ignore the one in the packed path,
splitting a large pack now costs what fits instead of the whole remainder,
and secret scanning and redaction stay linear on very long lines. The shipped
config schema is importable and matches what the loader accepts, Stripe
publishable keys are no longer redacted, fractional pack metadata is rejected
with a clear error, and a smaller split run cleans up the parts of a larger
one.

Related: [#162 - fix(secrets): keep scanning linear on long lines](https://github.com/KodYazicam/ctxpack/pull/162), [#164 - perf(pack): probe split parts exponentially](https://github.com/KodYazicam/ctxpack/pull/164), [#166 - fix(cli): remove stale split parts after a smaller run](https://github.com/KodYazicam/ctxpack/pull/166), [#168 - fix(diff): reject fractional token and size metadata](https://github.com/KodYazicam/ctxpack/pull/168), [#170 - fix(secrets): stop redacting Stripe publishable keys](https://github.com/KodYazicam/ctxpack/pull/170), [#172 - feat(action): config and no-config inputs](https://github.com/KodYazicam/ctxpack/pull/172), [#174 - chore: export the shipped schema and align it with the loader](https://github.com/KodYazicam/ctxpack/pull/174).

### Added

- The composite action gains `config` and `no-config` inputs, so a workflow
  can select a config file or ignore the one in the packed path. `no-config`
  wins when both are set, and both accept the same case-insensitive booleans
  as the other flags.
  ([#172](https://github.com/KodYazicam/ctxpack/pull/172), closes
  [#171](https://github.com/KodYazicam/ctxpack/issues/171))

### Changed

- Splitting a pack probes the part size exponentially instead of
  binary-searching the whole remainder for every part. A small
  `--split-tokens` over many large files went from quadratic (100 files took
  101 s) to proportional to the files that fit.
  ([#164](https://github.com/KodYazicam/ctxpack/pull/164), closes
  [#163](https://github.com/KodYazicam/ctxpack/issues/163))

### Fixed

- The shipped config schema is reachable as
  `@kodyazicam/ctxpack/ctxpack.schema.json` (and the package metadata as
  `@kodyazicam/ctxpack/package.json`), and its `$schema` / `header`
  constraints match what `loadConfig()` accepts.
  ([#174](https://github.com/KodYazicam/ctxpack/pull/174), closes
  [#173](https://github.com/KodYazicam/ctxpack/issues/173))
- Stripe publishable keys (`pk_live_`) are no longer redacted: Stripe expects
  them in client-side code and they grant no account access. Secret
  (`sk_live_`) and restricted (`rk_live_`) keys still are.
  ([#170](https://github.com/KodYazicam/ctxpack/pull/170), closes
  [#169](https://github.com/KodYazicam/ctxpack/issues/169))
- A JSON pack with fractional `tokens` or `size` metadata is rejected with a
  clear `files[i]` error instead of producing a diff that violates the MCP
  output schema.
  ([#168](https://github.com/KodYazicam/ctxpack/pull/168), closes
  [#167](https://github.com/KodYazicam/ctxpack/issues/167))
- A split run removes the leftover parts of a previous, larger series once
  the new parts are written. Only files that are recognizably ctxpack output
  are deleted; an unrelated file with the same numbered name survives, and a
  failed run deletes nothing.
  ([#166](https://github.com/KodYazicam/ctxpack/pull/166), closes
  [#165](https://github.com/KodYazicam/ctxpack/issues/165))

### Security

- Secret scanning and redaction stay linear on long single-line files: the
  key-name patterns are anchored to a token boundary instead of being retried
  at every offset of a long run, which took minutes on a minified or crafted
  file.
  ([#162](https://github.com/KodYazicam/ctxpack/pull/162), closes
  [#161](https://github.com/KodYazicam/ctxpack/issues/161))

**Full changelog:** [v1.6.1...v1.7.0](https://github.com/KodYazicam/ctxpack/compare/v1.6.1...v1.7.0)

## [1.6.1] - 2026-12-16

A correctness release for the walker and for secret handling: ignore matching
now works on UTF-8 bytes like git's wildmatch, redaction covers unquoted YAML
assignments and every routable GitLab token prefix, and public SSH keys are
packed again. A seeded packing-contract test pins the invariants that must hold
for every budget, format, and split.

Related: [#159 - fix(gitignore): match git's byte-oriented wildmatch for non-ASCII paths](https://github.com/KodYazicam/ctxpack/pull/159), [#160 - fix(secrets): unquoted YAML values, more GitLab prefixes, public keys](https://github.com/KodYazicam/ctxpack/pull/160).

### Added

- Unquoted `key: value` assignments (YAML) are redacted when the key is
  secret-named, exactly like `key=value` already was.
- GitLab token prefixes beyond `glpat-` (`glptt-`, `glrt-`, `gloas-`,
  `gldt-`, `glsoat-`, `glcbt-`, `glft-`, `glimt-`) are redacted.
- A seeded packing-contract test packs a random repository at several budgets
  and formats and checks what the API promises regardless of ranking: the
  budget holds once the empty render fits, every candidate is kept or dropped
  exactly once, secret files never appear, the JSON/XML/markdown document
  agrees with the kept list, and split parts keep every file once, in order,
  within their budget (a single oversized file excepted).

### Changed

- The README budget note now says that the generated intro counts toward the
  budget too, which the packing-contract test enforces: an empty JSON pack
  costs more than an empty markdown one.

### Fixed

- Ignore matching works on UTF-8 bytes like git's wildmatch: `?` and `[...]`
  classes consume one byte, so a multi-byte character needs several of them.
  Previously `?.txt` hid `é.txt`, which git keeps.
- Public SSH keys (`id_rsa.pub`, `id_ed25519.pub`, …) are packed again: only
  the private halves stay in the secret-file denylist.

### Pull requests

- [#159 - fix(gitignore): match git's byte-oriented wildmatch for non-ASCII paths](https://github.com/KodYazicam/ctxpack/pull/159)
- [#160 - fix(secrets): unquoted YAML values, more GitLab prefixes, public keys](https://github.com/KodYazicam/ctxpack/pull/160)

**Full changelog:** [v1.6.0...v1.6.1](https://github.com/KodYazicam/ctxpack/compare/v1.6.0...v1.6.1)

## [1.6.0] - 2026-12-16

Secret handling is hardened on every surface. Secret-bearing files can no
longer be packed by any option, redaction now covers the credential shapes
found in real `.env` files, URLs, and headers, and the CLI gains an explicit,
warning escape hatch for the rare case that needs one.

Related: [#157 - fix(secrets): harden secret-file denylist and redaction](https://github.com/KodYazicam/ctxpack/pull/157).

### Added

- `--allow-secret-files` is the CLI-only escape hatch for the secret-file
  denylist. It warns on stderr; the MCP server, the GitHub Action, and the
  config file have no equivalent.
- Redaction covers URL credentials (only the password is replaced),
  quoted JSON/YAML secret keys, unquoted `KEY=value` assignments for
  secret-named keys, and `Authorization: Basic`/`Bearer` headers.
  Placeholders (`changeme`, `your_*`, `<...>`, `${...}`, `process.env.*`,
  `xxxx`) are skipped.
- `tests/golden/` holds true-positive and must-not-redact fixtures, run by
  one test.

### Fixed

- Secret files are never packed, whatever `defaultIgnores`, `--include`,
  `--ignore`, or a negation says. `pack_context` and `stats_context` with
  `defaultIgnores: false` no longer include `.env`.
- `defaultIgnores` now only controls the built-in noise list; its
  description says so on every surface.
- `findSecrets` and `redactSecrets` share the same patterns and placeholder
  rules, so a hit and a redaction agree. SARIF reports the new kinds.

### Security

- A hard filename denylist blocks `.env`, `.env.*` (except
  `.example`/`.sample`/`.template`), `.envrc`, `*.pem`, `*.key`, `*.p12`,
  `*.p8`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `id_rsa*`, `id_dsa*`,
  `id_ecdsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `.pypirc`, `.pgpass`,
  `.htpasswd`, `.git-credentials`, and `credentials.json` on every surface.
  A file symlink is judged by its resolved target name too, so a harmless
  link name cannot smuggle a secret file into a pack.

### Pull requests

- [#157 - fix(secrets): harden secret-file denylist and redaction](https://github.com/KodYazicam/ctxpack/pull/157)

**Full changelog:** [v1.5.0...v1.6.0](https://github.com/KodYazicam/ctxpack/compare/v1.5.0...v1.6.0)

## [1.5.0] - 2026-12-16

A new path-list input lets another tool decide the file set, on every
surface: CLI, config, GitHub Action, MCP, and the library.

### Added

- `--files-from <file>` (config `filesFrom`, GitHub Action `files-from`, MCP
  `files` on `pack_context`, `scan_secrets`, and `stats_context`, library
  `readPathLists()`) packs only the paths listed in a file: one per line, or
  NUL-separated like `git ls-files -z`, with `-` reading stdin once. Entries
  are relative to the packed root; a BOM, CRLF, and blank lines are handled,
  and spaces or `#` are literal file-name characters. The list narrows rather
  than forces (ignore rules and `--include` still apply), intersects with
  `--since` / `--changed` / `--staged`, and an empty list keeps nothing. It is
  available on `ctxpack`, `ctxpack stats`, and `ctxpack secrets`.
  ([#156](https://github.com/KodYazicam/ctxpack/pull/156))

### Pull requests

- [#156 - feat(cli): --files-from, config filesFrom, and MCP files](https://github.com/KodYazicam/ctxpack/pull/156)

**Full changelog:** [v1.4.0...v1.5.0](https://github.com/KodYazicam/ctxpack/compare/v1.4.0...v1.5.0)

## [1.4.0] - 2026-12-16

The GitHub Action gains the CLI's git-aware filters, and ranking now treats a
monorepo package's directories the same at any depth.

### Added

- The GitHub Action exposes `since`, `changed`, and `staged`, matching the
  CLI's git-aware filters, so a workflow can pack only the files a pull
  request touches (the checkout must contain the base ref).
  ([#153](https://github.com/KodYazicam/ctxpack/pull/153), closes
  [#152](https://github.com/KodYazicam/ctxpack/issues/152))

### Fixed

- Ranking matches `src/`, `lib/`, `tests/`, and `docs/` at any depth: a
  monorepo package's source now outranks its tests exactly like the root's,
  instead of losing the boost below the packed root.
  ([#155](https://github.com/KodYazicam/ctxpack/pull/155), closes
  [#154](https://github.com/KodYazicam/ctxpack/issues/154))

### Pull requests

- [#153 - feat(action): pack only a pull request diff](https://github.com/KodYazicam/ctxpack/pull/153)
- [#155 - fix(pack): rank nested src, tests, and docs like the root](https://github.com/KodYazicam/ctxpack/pull/155)

**Full changelog:** [v1.3.0...v1.4.0](https://github.com/KodYazicam/ctxpack/compare/v1.3.0...v1.4.0)

## [1.3.0] - 2026-12-16

### Added

- `--header <text>` (config `header`, GitHub Action `header`, MCP
  `pack_context` `header`, library `header`) prepends an instruction or note
  to the pack: raw text in markdown, a `<header>` element in XML, and a
  `header` field in JSON. It counts against the token budget and is repeated
  in every part of a split pack.
- `ctxpack secrets [dir]` is the CLI counterpart of the MCP `scan_secrets`
  tool: it lists secret-like hits as `path:line  kind  redacted-snippet`
  without writing a pack. `--json` prints the structured result, `--limit`
  caps the hits, and `--fail-on-secrets` exits 1 when anything was found.
- `scanSecrets()` accepts `defaultIgnores`, matching the other walker-based
  helpers. The MCP `pack_context`, `scan_secrets`, and `stats_context` tools
  accept it too, so every walker-based tool and the CLI `--no-default-ignores`
  agree.
- `ctxpack secrets --changed/--since/--staged` (and the MCP `scan_secrets`
  `since`/`staged` inputs) scopes the scan to a git diff, exactly like pack and
  stats: `--changed` is `--since HEAD`, `--staged` compares the index, and
  `--staged --since <ref>` compares the index to a ref. This is the quickest
  way to check only the secrets a pull request touches.
- `--split-tokens <n>` (config `splitTokens`, GitHub Action `split-tokens`,
  library `splitPack()`) writes a pack as a numbered series (`out.1.md`,
  `out.2.md`, …) instead of one file. Each part is a complete pack within its
  own token budget in every format; `--max-tokens` still caps the whole pack,
  a single oversized file keeps a part to itself, `--summary` lists the parts,
  and parts from a previous run are never packed into the next one.
- MCP `stats_context` tool: summarizes what a pack would contain (files,
  bytes, estimated tokens, secret-like hits, per-extension breakdown, largest
  files) without rendering it. It accepts the same `include`, `ignore`, and
  `maxFileBytes` options as `pack_context`, plus `top`.
- `ctxpack stats --changed/--since/--staged` (and the same inputs on the MCP
  `stats_context` tool) scopes the scan to a git diff, exactly like pack:
  `--changed` is `--since HEAD`, `--staged` compares the index, and `--staged
  --since <ref>` compares the index to a ref.
- `ctxpack diff` accepts the walker filters (`--include`, `--ignore`,
  `--max-file-bytes`, `--no-default-ignores`) for directory sides, and the MCP
  `diff_context` tool exposes the same inputs. A JSON pack side already
  carries the filters it was written with.
- Secret patterns for JWTs (`eyJ…`), Google OAuth client secrets
  (`GOCSPX-…`), DigitalOcean (`dop_v1_…`, `doo_v1_…`), Supabase (`sbp_…`),
  Linear (`lin_api_…`), Groq (`gsk_…`), Replicate (`r8_…`), Databricks
  (`dapi…`), Doppler (`dp.pt.…`), Tailscale (`tskey-…`), and age
  (`AGE-SECRET-KEY-…`) credentials, and Slack app-level tokens (`xapp-…`) now
  join the existing `xox…` rule.
- `--ignore-file <file>` (repeatable) reads extra ignore globs from a file on
  `ctxpack`, `ctxpack stats`, `ctxpack secrets`, and `ctxpack diff`. The config
  file takes `ignoreFiles`, resolved relative to the config. Their patterns
  apply after nested `.gitignore` rules and before `--ignore`, so `--ignore`
  keeps the last word; an unreadable ignore file is a clear error.
- `ctxpack.schema.json` (JSON Schema draft 2020-12) describes the config file,
  and `$schema` is accepted inside `ctxpack.config.json` so editors can
  validate it. It ships with the npm package.
- `ctxpack secrets --sarif` prints SARIF 2.1.0 for GitHub code scanning: one
  rule per secret kind and one result per hit with the percent-encoded path
  and line, never the matched value. `--json` and `--sarif` are mutually
  exclusive, `--limit` caps the results, and the run's `properties` records the
  total hit count and whether it was truncated.
- The GitHub Action exposes `ignore-file`, matching the newly added CLI flag.
- A reproducible benchmark harness under [`bench/`](bench/README.md) compares
  ctxpack with repomix, gitingest, and code2prompt on the same checkout
  (output size, shared-tokenizer token count, and median wall time), with a
  documented snapshot of the result.

### Fixed

- The CLI's own output is skipped even when it is reached through a
  symlinked directory: `skipPaths` is compared both literally and at the real
  path the walker reports, so `ctxpack . -o link/out.md` no longer packs the
  previous `out.md` under its real name.
- A malformed bracket expression in an ignore file now matches nothing,
  exactly like git's wildmatch, instead of being retried as a literal `[`:
  `[a`, `[!]`, and an unknown POSIX class such as `[[:nope:]]` no longer hide
  a path that happens to start with those characters.
- Ignore files are split into lines like git: exactly one trailing CR is
  stripped per line, so a CRLF `.gitignore` (and a final line that ends in CR
  without a newline) behaves like an LF one. `--ignore-file` uses the same
  rules.
- `ctxpack diff` (and the MCP `diff_context` tool) detects a change past the
  per-file truncation limit. A truncated directory entry now carries a
  SHA-256 of the whole file, and the comparison also looks at the recorded
  size, so two files that share their first 200 KB are no longer reported as
  unchanged (the JSON pack has no digest, but its size still differs).
- Token estimation no longer stalls on a huge run of text without whitespace
  (a minified bundle, a base64 blob, one long log line): tiktoken input is
  encoded in bounded chunks, because its BPE is quadratic on a single 200 KB
  line. The summed count stays within a token or two of the whole-text count.
- A directory reachable both directly and through a symlink is always packed
  under its real path. Symlinked directories are walked after the real tree,
  so a nested link that the depth-first walk met first can no longer claim the
  path and rename the files of the directory it points at.
- The walker is now traversal-faithful for directory-only rules: a negation
  such as `!**/` no longer re-includes the files inside an ignored directory,
  and `foo/**/` no longer re-excludes a file under `foo/sub` after
  `!foo/sub/` un-ignored that directory. Both cases match `git ls-files`, and
  the seeded differential test grew the two pattern combinations.
- Packing a symlinked root honours the `.gitignore` files above it and
  `.git/info/exclude` from the root's real location. git resolves the working
  directory before looking for the repository; the walker used the link path
  and silently missed those rules.
- `--changed` and `--staged` work in a repository before its first commit:
  a working-tree diff uses the empty tree (everything is new) and a staged
  diff compares the index without requiring `HEAD`, matching git.
- Piping the output into a consumer that exits early (`ctxpack . | head`)
  exits quietly instead of crashing with an unhandled `EPIPE` stack trace.
- `--out` and `--summary` pointing at the same file is an error instead of
  silently replacing the context pack with the stats JSON.
- The GitHub Action rejects `out` and `summary` pointing at the same file
  instead of replacing the context pack with the stats JSON.
- The GitHub Action reads an explicitly empty boolean input as its documented
  default; an empty `fail-on-secrets` no longer turns the CI guard on.
- `pack()` reports secrets and redaction counts only for files that reached
  the output, so a secret in a file dropped by the token budget no longer
  inflates `result.secrets`, `redactedCount`, or the MCP `pack_context` stats.
- `findSecrets()` scans the whole text like `redactSecrets()` instead of one
  line at a time, so a secret split across lines is detected and
  `--fail-on-secrets`, `scan_secrets`, and the stats secret count agree with
  what redaction removes. Line numbers stay correct and the snippet never
  echoes the matched value.
- `ctxpack diff` packs a directory side without a token budget, so every file
  is compared. The old 80k default dropped files by rank and could report
  phantom added/removed entries after a small edit. `readSnapshot()` accepts
  an optional `maxTokens` for a deliberately budgeted view.
- `ctxpack diff` accepts `--` before a path that starts with `-`.
- `readSnapshot()` validates a JSON pack's `tokens` and `size` metadata
  (finite, non-negative numbers) instead of trusting arbitrary values.
- `scanSecrets()` rejects `text` and `root` together at the library boundary,
  not only in the MCP tool handler.
- `splitForEncoding()` always advances: a chunk boundary inside a surrogate
  pair with a chunk size of 1 returned an empty chunk forever and ran out of
  memory. The pair now stays in one chunk, which may exceed the size by one
  code unit when there is no room.
- An all-asterisk path segment such as `***` is a globstar, exactly like `**`
  in git's wildmatch. It was compiled as a regular `*`, so a rule like
  `x/***/y` did not match `x/a/b/y`. The seeded differential fuzz now includes
  `***` patterns.
- The markdown tree is fenced with a longer run of backticks than it contains,
  and a packed path's control characters are escaped in the markdown heading
  (`\n`, `\r`, `\t`) and in the XML `path` attribute (`&#10;`, `&#13;`,
  `&#9;`). A file whose name contains a fence or a newline can no longer break
  the pack's structure, and an XML parser can no longer normalize the path.
- The token-estimation docs no longer promise `cl100k_base`: with `tiktoken`
  installed, `estimateTokens` prefers gpt-4o's `o200k_base` encoder and falls
  back to `cl100k_base`.

## [1.2.1] - 2026-12-16

### Changed

- Relicensed from Apache-2.0 to MIT-0 (MIT No Attribution), removing all attribution and notice-retention requirements.

## [1.2.0] - 2026-12-16

### Added

- Reproducible demo project in [`examples/demo`](examples/demo/README.md): a tiny TypeScript fixture with a nested `.gitignore`, an ignored build artifact, and a README with the exact commands. A test packs it and asserts the kept and dropped paths, so the example cannot rot.
- `ctxpack stats [dir] [--json] [--top N]` and the library `collectStats()` / `formatStats()`: file count, on-disk bytes, estimated tokens, secret-like hits, a per-extension breakdown, and the largest files. It reuses the pack walker, so `--include`, `--ignore`, `--max-file-bytes`, `--no-default-ignores`, and the config file narrow the scan exactly like a pack.
- Secret patterns for Discord bot tokens, PyPI tokens (`pypi-…`), Postman API keys (`PMAK-…`), Shopify access tokens (`shpat_`, `shpca_`, `shppa_`, `shpss_`), Twilio API keys (`SK` + hex), and Azure Storage `AccountKey=` values.
- MCP `diff_context` tool: compares two directories or JSON packs and returns
  the added, removed, and changed files plus the token delta, mirroring
  `ctxpack diff`.
- \`--fail-on-secrets\` (CLI, \`ctxpack.config.json\`, and the GitHub Action's
  \`fail-on-secrets\` input) exits \`1\` when a secret-like string is in the
  packed output, even after redaction, so CI can stop and a human can look.
  \`--no-fail-on-secrets\` overrides a config that enables it, and the guard
  also runs with \`--dry-run\`.
- `--no-default-ignores` (and `defaultIgnores` in the config file) disables
  only the built-in noise list, so `--include 'dist/**'` can reach a generated
  file while `.gitignore` and `--ignore` still apply. `--default-ignores`
  re-enables it.
- GNU-style argument handling: `--flag=value` for every long option that
  takes a value, `--` to treat the rest of the command line as paths, and an
  error for a second positional path instead of silently packing the last one.
- `ctxpack diff <before> <after> [--json]` compares two directories or JSON
  packs and reports added, removed, and changed files plus the token delta.
  Library: `readSnapshot()`, `diffSnapshots()`, and `formatDiff()`.
- POSIX character classes inside bracket expressions (`[[:digit:]]`,
  `[![:space:]]`, `[[:alpha:]_]`) in `.gitignore`, `--ignore`, and `--include`
  globs, matching git's wildmatch.
- Project config file: `ctxpack.config.json` in the packed root (or
  `--config <file>`, disabled with `--no-config`) supplies defaults for
  `maxTokens`, `format`, `out`, `summary`, `tree`, `redact`, `include`,
  `ignore`, and `maxFileBytes`. CLI flags win over the config, arrays
  concatenate, and new `--tree` / `--redact` flags can re-enable what a config
  disables.
- Git-aware filtering: `--changed`, `--since <ref>`, and `--staged` pack only
  the files in a diff (plus untracked files for a working-tree comparison).
  The library exports `changedFiles()` and accepts `onlyPaths` on `pack()` /
  `walkFiles()`.
- Character classes (`[0-9]`, `[!abc]`) in `.gitignore`, `--ignore`, and
  `--include` globs.
- `--max-file-bytes <n>` on the CLI, matching the MCP tool and library option.
- Secret patterns for GitLab personal access tokens (`glpat-`), Hugging Face
  tokens (`hf_`), and SendGrid keys (`SG.`).
- Official GitHub Action (`action.yml`): packs a repository with configurable
  path, output, budget, format, include/ignore globs, truncation, redaction,
  tree, summary, and package version. Exposes `tokens`, `files`, and `summary`
  outputs.

### Fixed

- Packing a subdirectory now honours `.git/info/exclude` and the `.gitignore` files above it, with git's precedence (info/exclude, shallower, deeper, then the packed root's own rules) and path anchoring. A linked worktree reads the shared `info/exclude` through `commondir`, and a root that an ancestor ignores packs nothing, exactly like `git ls-files` from there. Global `core.excludesFile` is out of scope.
- File ordering is locale-independent: the walker, the snapshot reader, diff lists, and tree keys share one code-unit comparator, so the same repository packs to the same output on every machine (and under any `LC_ALL`) instead of following the runtime collation.
- `--changed`, `--since`, and `--staged` read git's NUL-separated output (`-z`), so non-ASCII names, filenames with leading or trailing spaces, and even a newline in a name are packed exactly as git reports them instead of being quoted, trimmed, or split. `onlyPaths` now normalizes the platform separator only, keeping a backslash in a POSIX filename.
- A slash inside a bracket expression is a class member, not a path separator: `[a/b].txt` now matches `a.txt` and `b.txt` like git's wildmatch instead of splitting into two broken segments, and the pattern is still anchored because git anchors on any slash.
- An escaped separator after a globstar (`**\/x`) still has to match a real slash, so the globstar consumes at least one component: `a/x` matches, `x` does not, exactly like git.
- A directory-only rule that ends in `/**/` no longer hides files directly under the matched directory: `foo/**/` keeps `foo/a.txt` (git only matches the directory `foo/sub`), while `foo/sub/a.txt` stays hidden as before. A plain trailing `/**` also leaves the directory itself alone (`abc/**` does not hide `abc`), so a negation below it can still apply.
- `.git` is never packed, even when a `.gitignore` negation (`!**`) would re-include it. git refuses to track anything inside it, and packing it dumped hooks, objects, and config into the context.
- A `--since` value that starts with `-` is rejected as an invalid git revision instead of being passed to git as an option: `--since=--output=<file>` could make git write to an arbitrary path, and `--ext-diff` could run an external diff driver. The check lives in `changedFiles()`, so the CLI, the library, and the MCP tool are all covered.
- A failed `--out` write no longer leaves a `--summary` file behind: the
  summary is written only after the main output succeeds.
- The composite action now fails the step on an invalid `redact` or `tree`
  input instead of printing an error annotation and continuing with the
  default.
- The walker now judges each path on its own segments after pruning an ignored directory, matching git's traversal. A negation below an un-ignored directory applies to its children (`cache` + `!cache/` keeps `cache/b.txt`), and a trailing `/**` no longer hides the directory from a deeper negation (`foo/**` + `!important.tmp` keeps `foo/important.tmp`). A new differential test compares the walker with `git ls-files` on real pattern combinations.
- The walker visits directory entries in sorted order, with real entries before symlinks, so a directory reachable both directly and through a symlink is always packed once, under its real path, instead of an OS-dependent one.
- The `--out` and `--summary` files are no longer packed into the output when
  they already exist inside the packed root. Re-running
  `ctxpack . -o prompt.md` used to nest the previous pack into itself on every
  run, growing without bound and re-exposing old content; the skip also wins
  over an explicit `--include`.
- The `--no-redact` warning only counts secrets in files that are actually in
  the output; a file dropped by the token budget no longer triggers
  "secret-like string(s) left in output".
- `--include` now honours `!` negation: the last matching glob wins and
  nothing is included by default, so
  `--include 'src/**' --include '!src/vendor/**'` works instead of silently
  including the negated path.
- A `.gitignore` that is a directory, unreadable, or removed mid-walk no
  longer crashes the pack; it contributes no rules.
- `--ignore` globs now take precedence over nested `.gitignore` files, as
  documented, instead of being overridden by a nested negation.
- A negated ignore rule (`!logs/`) no longer re-includes every file below the
  matched directory. Git only unignores the path the negation matches, so
  `*.log` still hides `logs/app.log`; `!logs/**` still re-includes the subtree.
- The CLI no longer consumes another flag as an option value:
  `ctxpack . -o --dry-run` exits 1 with `-o requires a value` instead of
  writing a file literally named `--dry-run`.
- `scan_secrets` (MCP) fails with `root does not exist` /
  `root is not a directory` instead of returning a successful empty scan.
- `pack()` rejects a non-positive or non-finite `maxTokens` and an unknown
  `format` instead of silently ignoring them; `walkFiles()` rejects a
  non-positive or non-integer `maxFileBytes`.
- The GitHub Action parses the `redact` and `tree` inputs case-insensitively
  (`True` no longer disables redaction) and fails on values other than
  true/false.
- The MCP `maxFileBytes` description now says files are truncated, not
  skipped, matching the walker.
- Ignore and include matching no longer compiles to a backtracking regular
  expression. A crafted pattern such as repeated `**/` segments could hang the
  process on an ordinary path (catastrophic backtracking); matching is now a
  bounded dynamic program.
- `**` is a globstar only as a whole path segment. Inside a segment
  (`a**b.txt`) it now behaves like `*` and no longer crosses `/`, matching git.
- Backslash escapes in ignore files are honoured: `\!important.txt`,
  `\#notes.md`, `\*literal.txt`, and escaped trailing spaces match literally
  instead of being read as negation, a comment, or a wildcard. A UTF-8 BOM at
  the start of a `.gitignore` is stripped.
- A trailing `/**` no longer hides a *file* that shares the directory's name; the directory's contents are still covered.
- Oversized files are read up to `maxFileBytes` instead of being loaded into
  memory in full before truncation, so a huge unignored file cannot exhaust
  memory.
- The CLI reports output and summary write failures with exit code 1 instead of
  an uncaught stack trace.
- The token budget now covers the rendered output (tree, headings, JSON
  punctuation), not just file bodies. The pack is trimmed until it fits instead
  of exceeding `--max-tokens`.
- `--dry-run` no longer writes the `--summary` file.
- Options that require a value (`-o`, `-m`, `-f`, `--ignore`, `--include`,
  `--summary`, `--max-file-bytes`) fail with a clear message instead of being
  silently accepted.
- A missing or non-directory root fails with exit code 1 instead of producing an
  empty pack; the library throws.
- XML output strips characters that are invalid in XML 1.0.
- Symlinked files and directories are only followed when their real path stays
  inside the requested root. A link can no longer pull files from outside the
  tree into the pack.
- Secret snippets are redacted before they are shortened, so a long line can no
  longer echo the matched secret. The generic assignment rule no longer
  re-counts a value that another pattern already redacted.
- Directory-only ignore rules (`dist/`) no longer hide a *file* with the same
  name, and nested `.gitignore` rules no longer leak outside their directory.

### Changed

- The walker resolves directory real paths incrementally instead of calling `realpathSync` for every directory, and checks the directory listing instead of an `existsSync` per `.gitignore`. Walking a 1000-level tree dropped from minutes to seconds; symlink resolution and loop detection are unchanged.
- Documented a monorepo include/exclude example and covered it with a test.
- `--include` now shares `.gitignore` glob semantics with `--ignore` (`*.ts`
  matches at any depth, a pattern containing `/` is anchored, `?` works).
- File truncation no longer splits a multi-byte UTF-8 character.
- The fallback token heuristic now weights non-English text by character class
  (CJK highest, then accented Latin/Cyrillic/Arabic, then ASCII), so non-English
  source files are no longer under-budgeted. `tiktoken` is still used when
  installed.
- Raised the coverage floor to 90% statements/lines/functions and 85% branches,
  with new tests for CLI validation and stdout output, walker edge cases
  (binary files, symlink loops, 4-byte UTF-8 truncation), character classes,
  and the version fallback.

### Security

- PEM private keys are redacted as a whole block (RSA, EC, DSA, OPENSSH,
  ENCRYPTED, and PGP), not just the `BEGIN` header, so the key material can no
  longer reach the packed output. An unterminated block is redacted to the end
  of the file.
- Hardened `.gitignore` glob compilation: regex metacharacters are escaped,
  only `*`, `**`, and `?` are treated as operators, and oversized patterns are
  ignored instead of compiled.
- Upgraded `vitest` and `@vitest/coverage-v8` to 5.1.0, clearing the dev-only
  dependency advisories. Added coverage tests for tree rendering, include
  globs, file token totals, and nested ignore rules.

## [1.1.0] - 2026-10-29

### Added

- `ctxpack mcp`: a local stdio Model Context Protocol server for AI agents.
- MCP tools: `pack_context`, `estimate_tokens`, and `scan_secrets`.
- `@kodyazicam/ctxpack/mcp` export for building the MCP server programmatically.
- Agent setup docs for Claude Desktop, Claude Code, Cursor, and other MCP clients.

### Changed

- `@modelcontextprotocol/server` and `zod` are optional dependencies, loaded only by the MCP command.
- Core CLI and library still work without the MCP SDK; the packer remains local-only and network-free.

## [1.0.1] - 2026-10-29

### Changed

- Releases are now published to npm from GitHub Actions using trusted publishing (OIDC), with provenance and no long-lived npm tokens.

## [1.0.0] - 2026-10-29

### Added

- First public npm release: `@kodyazicam/ctxpack`.
- Git-aware file walking with root and nested `.gitignore` support.
- Token-budgeted markdown, XML, and JSON context packs.
- Secret detection and redaction, including OpenAI, Anthropic, AWS, GitHub,
  Stripe, Slack, Google, Telegram, npm, and PEM key patterns.
- `--dry-run`, `--verbose`, `--summary`, `--include`, and `--ignore` controls.
- Library API for embedding the packer in other tools.

### Notes

- No network calls and no API keys.
- `tiktoken` is optional; the package falls back to a deterministic token
  estimate when it is not installed.
