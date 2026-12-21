import {
  cpSync,
  existsSync,
  linkSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { pack, splitPack, type PackedFile } from "../src/pack.js";
import { estimateTokens, estimateTokensOfFiles, heuristicTokens } from "../src/tokens.js";
import { redactSecrets, findSecrets } from "../src/secrets.js";
import { run, trapBrokenPipe } from "../src/cli.js";
import { invokedDirectly } from "../src/main.js";
import { buildTree, walkFiles } from "../src/walk.js";
import { packageVersion } from "../src/version.js";

describe("pack with a name that is not valid UTF-8", () => {
  it.skipIf(process.platform === "darwin" || process.platform === "win32")(
    "keeps the content and shows the quoted name in every format",
    () => {
      const root = mkdtempSync(join(tmpdir(), "ctxpack-raw-pack-"));
      const name = Buffer.concat([
        Buffer.from("bad"),
        Buffer.from([0xff]),
        Buffer.from("name.txt"),
      ]);
      writeFileSync(Buffer.concat([Buffer.from(`${root}/`), name]), "raw content\n");
      for (const format of ["markdown", "xml", "json"] as const) {
        const result = pack({ root, format });
        expect(result.files.map((file) => file.path)).toEqual(['"bad\\377name.txt"']);
        expect(result.output).toContain("raw content");
        if (format === "json") {
          expect(JSON.parse(result.output).files[0].path).toBe('"bad\\377name.txt"');
        } else {
          expect(result.output).toContain('bad\\377name.txt');
        }
      }
    },
  );
});

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxpack-"));
  writeFileSync(join(dir, "README.md"), "# Demo\n\nHello world.\n");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2),
  );
  mkdirSync(join(dir, "src"));
  writeFileSync(
    join(dir, "src", "index.ts"),
    'export const n = 42;\nconst key = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n',
  );
  writeFileSync(join(dir, ".gitignore"), "secret.txt\n");
  writeFileSync(join(dir, "secret.txt"), "should-be-ignored\n");
  mkdirSync(join(dir, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1\n");
  writeFileSync(join(dir, ".env"), "SECRET=super-secret-value\n");
  writeFileSync(join(dir, ".env.example"), "SECRET=\n");
  mkdirSync(join(dir, "pkg"));
  writeFileSync(join(dir, "pkg", ".gitignore"), "generated.ts\n");
  writeFileSync(join(dir, "pkg", "keep.ts"), "export const keep = 1;\n");
  writeFileSync(join(dir, "pkg", "generated.ts"), "export const generated = 1;\n");
  return dir;
}

describe("estimateTokens", () => {
  it("returns a positive integer for source-like text", () => {
    const n = estimateTokens("function hello() { return 'world'; }");
    expect(n).toBeGreaterThan(0);
    expect(Number.isInteger(n)).toBe(true);
    expect(heuristicTokens("abc")).toBeGreaterThan(0);
    expect(estimateTokensOfFiles([{ content: "hello world" }, { content: "" }])).toBeGreaterThan(0);
  });

  it("does not underestimate non-English text", () => {
    const ascii = "abcdefgh";
    const turkish = "değişken";
    const cyrillic = "привет!!";
    const cjk = "你好世界你好世界";
    expect(heuristicTokens(turkish)).toBeGreaterThan(heuristicTokens(ascii));
    expect(heuristicTokens(cyrillic)).toBeGreaterThan(heuristicTokens(ascii));
    expect(heuristicTokens(cjk)).toBeGreaterThan(heuristicTokens(turkish));
    expect(heuristicTokens(cjk)).toBeGreaterThanOrEqual(8);
  });
});

describe("secrets", () => {
  it("finds and redacts openai-like keys including sk-proj", () => {
    const text = 'const k = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";';
    expect(findSecrets(text).some((h) => h.kind === "openai-key")).toBe(true);
    expect(redactSecrets(text).text).toContain("[REDACTED]");
    const proj = 'const k = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";';
    expect(findSecrets(proj).some((h) => h.kind === "openai-key")).toBe(true);
  });

  it("finds github fine-grained tokens and stripe live keys", () => {
    expect(findSecrets("github_pat_abcdefghijklmnopqrstuvwxyz").length).toBeGreaterThan(0);
    expect(findSecrets("sk_live_abcdefghijklmnopqrstuv").length).toBeGreaterThan(0);
  });

  it("finds google, telegram, npm, and slack webhook secrets", () => {
    const google = 'const k = "AIzaSyA1234567890abcdefghijklmnopqrstuv";';
    expect(findSecrets(google).some((h) => h.kind === "google-api-key")).toBe(true);
    expect(redactSecrets(google).text).toContain("[REDACTED]");

    const telegram = 'const t = "123456789:AAEqwertyuiopasdfghjklzxcvbnm_12345";';
    expect(findSecrets(telegram).some((h) => h.kind === "telegram-bot-token")).toBe(true);
    expect(redactSecrets(telegram).text).toContain("[REDACTED]");

    const npm = "// npm_Nkqrstuvwxyz0123456789abcdefghijklmn";
    expect(findSecrets(npm).some((h) => h.kind === "npm-token")).toBe(true);

    const slack = ["https://hooks.slack.com/services/T00000000", "B11111111", "XXXXXXXXXXXXXXXXXXXXXXXX"].join("/");
    expect(findSecrets(slack).some((h) => h.kind === "slack-webhook")).toBe(true);
    expect(redactSecrets(slack).text).toContain("[REDACTED]");
    expect(findSecrets("xapp-1-A12345678-abcdef").some((h) => h.kind === "slack-token")).toBe(true);
  });

  it("finds gitlab, huggingface, and sendgrid tokens", () => {
    expect(findSecrets("glpat-abcdefghijklmnopqrst").some((h) => h.kind === "gitlab-token")).toBe(true);
    expect(findSecrets(`hf_${"a".repeat(30)}`).some((h) => h.kind === "huggingface-token")).toBe(true);
    const sendgrid = `SG.${"a".repeat(22)}.${"b".repeat(43)}`;
    expect(findSecrets(sendgrid).some((h) => h.kind === "sendgrid-key")).toBe(true);
    expect(redactSecrets(sendgrid).text).toContain("[REDACTED]");
  });

  it("finds discord, pypi, postman, shopify, twilio, and azure storage keys", () => {
    const samples: Array<[string, string]> = [
      ["discord-bot-token", `M${"a".repeat(23)}.${"b".repeat(6)}.${"c".repeat(27)}`],
      ["pypi-token", `pypi-AgEIcHlwaS5vcmc${"a".repeat(60)}`],
      ["postman-key", `PMAK-${"a".repeat(24)}-${"b".repeat(34)}`],
      ["shopify-token", `shpat_${"0123456789abcdef".repeat(2)}`],
      ["twilio-api-key", `SK${"0123456789abcdef".repeat(2)}`],
      ["azure-storage-key", `AccountKey=${"A".repeat(86)}==`],
    ];
    for (const [kind, text] of samples) {
      expect(findSecrets(text).some((h) => h.kind === kind), kind).toBe(true);
      expect(redactSecrets(text).text, kind).toBe("[REDACTED]");
    }
  });

  it("finds newer provider tokens, JWTs, and age/tailscale keys", () => {
    const samples: Array<[string, string]> = [
      ["google-oauth-secret", `GOCSPX-${"a".repeat(28)}`],
      ["digitalocean-token", `dop_v1_${"a".repeat(64)}`],
      ["digitalocean-token", `doo_v1_${"a".repeat(64)}`],
      ["supabase-token", `sbp_${"a".repeat(40)}`],
      ["linear-token", `lin_api_${"a".repeat(40)}`],
      ["groq-key", `gsk_${"a".repeat(52)}`],
      ["replicate-token", `r8_${"a".repeat(37)}`],
      ["databricks-token", `dapi${"0123456789abcdef".repeat(2)}`],
      ["doppler-token", `dp.pt.${"a".repeat(43)}`],
      ["age-secret-key", `AGE-SECRET-KEY-1${"Q".repeat(58)}`],
      ["tailscale-key", `tskey-auth-${"a".repeat(30)}`],
      ["tailscale-key", `tskey-auth-abcDEF1CNTRL-${"0123456789abcdef".repeat(2)}`],
      ["jwt", `eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.${"c".repeat(20)}`],
    ];
    for (const [kind, text] of samples) {
      expect(findSecrets(text).some((h) => h.kind === kind), kind).toBe(true);
      expect(redactSecrets(text).text, kind).toBe("[REDACTED]");
    }
    // A quoted JWT must not be counted twice (specific rule + generic assignment).
    const quoted = `token: "eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.${"c".repeat(20)}"`;
    expect(redactSecrets(quoted).count).toBe(1);
  });

  it("never echoes a secret in a long-line snippet", () => {
    const key = "sk-abcdefghijklmnopqrstuvwxyz1234567890abcdef";
    const line = `const apiKey = "${key}"; // ${"padding ".repeat(20)}`;
    const hit = findSecrets(line)[0];
    expect(hit).toBeDefined();
    expect(hit.snippet).not.toContain(key);
    expect(hit.snippet).toContain("[REDACTED]");
  });

  it("redacts a PEM private key as a whole block, not just the header", () => {
    const pem = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEAsecretbody",
      "qwertyuiop",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    const result = redactSecrets(pem);
    expect(result.count).toBe(1);
    expect(result.text).not.toContain("secretbody");
    expect(result.text).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(result.text).not.toContain("END RSA PRIVATE KEY");
    expect(result.text).toContain("before");
    expect(result.text).toContain("after");
    const hit = findSecrets(pem)[0];
    expect(hit.kind).toBe("private-key");
    expect(hit.snippet).not.toContain("secretbody");
  });

  it("redacts OPENSSH and PGP private keys, and an unterminated block", () => {
    const openssh = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----";
    expect(redactSecrets(openssh).text).toBe("[REDACTED]");
    const pgp = "-----BEGIN PGP PRIVATE KEY BLOCK-----\ndata\n-----END PGP PRIVATE KEY BLOCK-----";
    expect(redactSecrets(pgp).text).toBe("[REDACTED]");
    // A truncated key has no END marker: redact everything that follows.
    expect(redactSecrets("-----BEGIN EC PRIVATE KEY-----\nAAAA").text).toBe("[REDACTED]");
  });

  it("counts a redaction once even when the generic rule also matches", () => {
    const result = redactSecrets('const token = "ghp_aaaaaaaaaaaaaaaaaaaaaaaa";');
    expect(result.count).toBe(1);
    expect(result.text).toContain("[REDACTED]");
  });

  it("finds a secret split across lines, like redaction does", () => {
    const text = 'password =\n  "hunter2hunter2"\n';
    const hits = findSecrets(text);
    expect(hits).toHaveLength(1);
    expect(hits[0].line).toBe(1);
    expect(hits[0].snippet).not.toContain("hunter2");
    expect(redactSecrets(text).count).toBe(1);
  });

  it("keeps line numbers correct after a multi-line match", () => {
    const text = [
      "head",
      "-----BEGIN RSA PRIVATE KEY-----",
      "body",
      "-----END RSA PRIVATE KEY-----",
      "tail",
      'const k = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";',
    ].join("\n");
    const hits = findSecrets(text);
    expect(hits.find((hit) => hit.kind === "private-key")?.line).toBe(2);
    expect(hits.find((hit) => hit.kind === "openai-key")?.line).toBe(6);
  });
});

describe("invokedDirectly", () => {
  it("recognizes an npm bin symlink as the CLI entrypoint", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-bin-"));
    const target = join(dir, "cli.js");
    const link = join(dir, "ctxpack");
    writeFileSync(target, "#!/usr/bin/env node\n");
    symlinkSync(target, link);
    const original = process.argv[1];
    process.argv[1] = link;
    try {
      expect(invokedDirectly(pathToFileURL(target).href)).toBe(true);
    } finally {
      process.argv[1] = original;
    }
  });

  it("returns false when there is no entry or it cannot be resolved", () => {
    const original = process.argv[1];
    try {
      process.argv[1] = "";
      expect(invokedDirectly("file:///x/cli.js")).toBe(false);
      process.argv[1] = "/nonexistent/entry.js";
      expect(invokedDirectly("file:///nonexistent/cli.js")).toBe(false);
      // Both the real path and the URL fallback fail: give up, do not throw.
      expect(invokedDirectly("not a url")).toBe(false);
    } finally {
      process.argv[1] = original;
    }
  });
});

describe("packageVersion", () => {
  it("falls back when package.json cannot be read", () => {
    expect(packageVersion("file:///nonexistent/dir/version.js")).toBe("1.0.0");
  });
});

describe("pack", () => {
  it("packs markdown with tree, skips gitignored paths, redacts secrets", () => {
    const root = fixture();
    const result = pack({ root, maxTokens: 20_000, format: "markdown" });
    expect(result.output).toContain("# Demo");
    expect(result.output).toContain("src/index.ts");
    expect(result.output).not.toContain("should-be-ignored");
    expect(result.output).not.toContain("left-pad");
    expect(result.output).not.toContain("super-secret-value");
    expect(result.output).toContain(".env.example");
    expect(result.output).toContain("[REDACTED]");
    expect(result.tree).toContain("src");
    expect(result.tree).not.toContain("secret.txt");
    expect(result.files.length).toBeGreaterThan(0);
    expect(result.output).toContain("pkg/keep.ts");
    expect(result.output).not.toContain("generated = 1");
  });

  it("is deterministic: the same tree packs to the same output", () => {
    const root = fixture();
    expect(pack({ root, maxTokens: 20_000 }).output).toBe(pack({ root, maxTokens: 20_000 }).output);
  });

  it("does not break markdown fences when a file contains backticks", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-fence-"));
    writeFileSync(join(dir, "note.md"), "```\nsecret fence\n```\n");
    const result = pack({ root: dir, format: "markdown", tree: false });
    expect(result.output).toContain("````md");
    expect(result.output).toContain("secret fence");
  });

  it("does not break the markdown tree fence when a file name contains backticks", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-tree-fence-"));
    writeFileSync(join(dir, "```"), "x\n");
    const result = pack({ root: dir, format: "markdown", maxTokens: 20_000 });
    expect(result.output).toContain("````\n└── ```\n````");
  });

  it("escapes control characters in markdown headings and xml path attributes", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-odd-name-"));
    writeFileSync(join(dir, "weird\nname.txt"), "y\n");
    writeFileSync(join(dir, "tab\tname.txt"), "z\n");
    writeFileSync(join(dir, "c1\u009bname.txt"), "w\n");
    writeFileSync(join(dir, "evil\u202Etxt.ts"), "v\n");
    writeFileSync(join(dir, "line\u2028separator.txt"), "u\n");
    const markdown = pack({ root: dir, format: "markdown", tree: false });
    expect(markdown.output).toContain("## weird\\nname.txt");
    expect(markdown.output).not.toContain("## weird\nname.txt");
    expect(markdown.output).toContain("## tab\\tname.txt");
    // C1 controls are escape introducers too (U+009B is CSI): display text
    // shows them escaped instead of handing them to the terminal.
    expect(markdown.output).toContain("## c1\\u009bname.txt");
    expect(markdown.output).not.toContain("\u009b");
    // A bidi override reorders the rest of the line, so the displayed name
    // would not be the packed one (Trojan Source).
    expect(markdown.output).toContain("## evil\\u202etxt.ts");
    expect(markdown.output).not.toContain("\u202e");
    // U+2028 is a line break to some terminals, editors, and renderers.
    expect(markdown.output).toContain("## line\\u2028separator.txt");
    expect(markdown.output).not.toContain("\u2028");
    const xml = pack({ root: dir, format: "xml", tree: false });
    expect(xml.output).toContain('path="weird&#10;name.txt"');
    expect(xml.output).toContain('path="tab&#9;name.txt"');
  });

  it("keeps an XML-unrepresentable path character as display text", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-xml-path-"));
    writeFileSync(join(dir, "a\u0001b.txt"), "one\n");
    writeFileSync(join(dir, "ab.txt"), "two\n");
    writeFileSync(join(dir, "non\uFFFechar.txt"), "three\n");
    const xml = pack({ root: dir, format: "xml", tree: false });
    // XML 1.0 cannot carry these characters at all, but the path attribute is
    // the file's identifier: the display form keeps the two files distinct
    // instead of both collapsing to "ab.txt".
    expect(xml.output).toContain('path="a\\u0001b.txt"');
    expect(xml.output).toContain('path="non\\ufffechar.txt"');
    expect(xml.output.match(/path="ab\.txt"/g)).toHaveLength(1);
  });

  it("keeps a literal backslash-u name distinct from an XML-unrepresentable character", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-xml-path-escape-"));
    writeFileSync(join(dir, "a\u0001b.txt"), "one\n");
    writeFileSync(join(dir, "a\\u0001b.txt"), "two\n");
    const xml = pack({ root: dir, format: "xml", tree: false });
    // The display form for a character XML cannot carry is `\uXXXX`. A path
    // that literally contains that text escapes its backslash as `\\`, so the
    // two files never share one path attribute.
    expect(xml.output).toContain('path="a\\u0001b.txt"');
    expect(xml.output).toContain('path="a\\\\u0001b.txt"');
  });

  it("keeps a carriage return in xml content as a character reference", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-xml-cr-"));
    writeFileSync(join(dir, "crlf.txt"), "a\r\nb\rc\n");
    const xml = pack({ root: dir, format: "xml", tree: false });
    // Every XML parser normalizes a literal CR (CRLF and a lone CR become
    // LF) before reading the document; only a character reference survives.
    expect(xml.output).toContain("a&#13;\nb&#13;c\n");
    expect(xml.output).not.toContain("\r");
    // The header is content too, and goes through the same escape.
    const header = pack({ root: dir, format: "xml", tree: false, header: "one\rtwo" });
    expect(header.output).toContain("<header>one&#13;two</header>");
    expect(header.output).not.toContain("\r");
  });

  it("respects token budget by dropping low-priority files", () => {
    const root = fixture();
    const tiny = pack({ root, maxTokens: 80, format: "markdown", tree: false });
    const big = pack({ root, maxTokens: 50_000, format: "markdown", tree: false });
    expect(tiny.files.length).toBeLessThanOrEqual(big.files.length);
    expect(tiny.dropped.length).toBeGreaterThanOrEqual(0);
    expect(tiny.tree).toBe("");
  });

  it("combines include and ignore globs for a monorepo", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-monorepo-"));
    const write = (rel: string, body: string) => {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, body);
    };
    write("apps/web/src/index.ts", "export const web = 1;\n");
    write("apps/api/src/index.ts", "export const api = 1;\n");
    write("packages/ui/src/button.ts", "export const button = 1;\n");
    write("packages/ui/src/button.test.ts", "export const test = 1;\n");
    write("packages/generated/types.ts", "export type Generated = 1;\n");
    const result = pack({
      root: dir,
      include: ["apps/web/**", "packages/ui/**"],
      extraIgnore: ["**/*.test.ts", "**/generated/**"],
      tree: false,
      maxTokens: 20_000,
    });
    expect(result.output).toContain("apps/web/src/index.ts");
    expect(result.output).toContain("packages/ui/src/button.ts");
    expect(result.output).not.toContain("apps/api");
    expect(result.output).not.toContain("button.test.ts");
    expect(result.output).not.toContain("packages/generated");
  });

  it("ranks nested src/lib, tests, and docs like their root counterparts", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-rank-"));
    const write = (rel: string, body: string) => {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, body);
    };
    // Identical content and size: only the path rules can separate them.
    const body = "export const value = 1;\n";
    write("packages/ui/src/a.ts", body);
    write("packages/ui/tests/a.ts", body);
    write("packages/ui/core/a.ts", body);
    write("packages/ui/zzz/a.ts", body);
    const result = pack({ root: dir, maxTokens: 20_000, tree: false });
    expect(result.files.map((file) => file.path)).toEqual([
      "packages/ui/src/a.ts",
      "packages/ui/tests/a.ts",
      "packages/ui/core/a.ts",
      "packages/ui/zzz/a.ts",
    ]);
  });

  it("ranks the manifests, build files, and source of every ecosystem", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-rank-manifests-"));
    const write = (rel: string, body: string) => {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, body);
    };
    // Identical content and size: only the path rules can separate them.
    const body = "x = 1\n";
    const manifests = [
      "pom.xml",
      "Gemfile",
      "composer.json",
      "Cargo.toml",
      "app/Foo.csproj",
      "Package.swift",
      "requirements-dev.txt",
      "build.gradle.kts",
      "pubspec.yaml",
    ];
    for (const manifest of manifests) write(manifest, body);
    write("Makefile", body);
    write("Dockerfile", body);
    write("tsconfig.json", body);
    write("README.md", body);
    write("plain.rb", body);
    write("plain.cs", body);
    write("Main.kt", body);
    const order = pack({ root: dir, maxTokens: 20_000, tree: false }).files.map((file) => file.path);
    const rank = (path: string): number => {
      const index = order.indexOf(path);
      expect(index, `${path} should be packed`).toBeGreaterThanOrEqual(0);
      return index;
    };
    // A manifest outranks plain source of any language. A manifest that is
    // also source (Package.swift, build.gradle.kts) stacks both boosts, so the
    // README comparison uses the plain manifests only.
    const plainManifests = ["pom.xml", "Gemfile", "composer.json", "Cargo.toml", "requirements-dev.txt", "pubspec.yaml"];
    for (const manifest of manifests) {
      for (const source of ["plain.rb", "plain.cs", "Main.kt"]) {
        expect(rank(manifest)).toBeLessThan(rank(source));
      }
    }
    for (const manifest of plainManifests) {
      expect(rank("README.md")).toBeLessThan(rank(manifest));
    }
    // Build files outrank plain source too, but stay below a manifest.
    for (const build of ["Makefile", "Dockerfile", "tsconfig.json"]) {
      expect(rank(build)).toBeLessThan(rank("plain.rb"));
      expect(rank("pom.xml")).toBeLessThan(rank(build));
    }
    // A nested manifest is ranked like the root one, not like a random file.
    expect(rank("app/Foo.csproj")).toBeLessThan(rank("plain.rb"));
  });

  it("emits xml and json", () => {
    const root = fixture();
    const xml = pack({ root, format: "xml", tree: false });
    const json = pack({ root, format: "json", tree: false });
    expect(xml.output).toContain("<context");
    expect(JSON.parse(json.output).generator).toBe("ctxpack");
  });

  it("prepends a custom header in every format and budgets it", () => {
    const root = fixture();
    const header = "Review this change for <security> bugs & edge cases.";
    const markdown = pack({ root, header, tree: false });
    expect(markdown.output.startsWith(header)).toBe(true);
    expect(markdown.output.indexOf(header)).toBeLessThan(markdown.output.indexOf("# Context pack"));

    const xml = pack({ root, header, format: "xml", tree: false });
    expect(xml.output).toContain(
      "<header>Review this change for &lt;security&gt; bugs &amp; edge cases.</header>",
    );

    const json = pack({ root, header, format: "json", tree: false });
    expect(JSON.parse(json.output).header).toBe(header);
    // No header means no new JSON field, so existing consumers keep their shape.
    expect(JSON.parse(pack({ root, format: "json", tree: false }).output).header).toBeUndefined();

    // The header is part of the rendered output, so it eats the budget first.
    const bigHeader = "TASK ".repeat(50);
    const squeezed = pack({ root, header: bigHeader, maxTokens: 40, tree: false });
    expect(squeezed.files).toEqual([]);
    expect(squeezed.output).toContain(bigHeader.trim());

    // Every split part carries it too.
    const full = pack({ root, header, tree: false, maxTokens: 20_000 });
    const parts = splitPack(full.files, { root, maxTokens: 60, header });
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.output.startsWith(header)).toBe(true);

    expect(() => pack({ root, header: 42 as never })).toThrow(/header/);
  });

  it("redacts secrets in the header and reports them like file content", () => {
    const root = mkdtempSync(join(tmpdir(), "ctxpack-header-secret-"));
    writeFileSync(join(root, "main.ts"), "export const ok = 1;\n");
    const key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const header = `rotate the leaked token ${key} before shipping`;

    for (const format of ["markdown", "xml", "json"] as const) {
      const result = pack({ root, header, format, tree: false });
      expect(result.output, format).not.toContain(key);
      expect(result.output, format).toContain("[REDACTED]");
      expect(result.redactedCount, format).toBeGreaterThan(0);
      const hit = result.secrets.find((secret) => secret.path === "<header>");
      expect(hit?.kind, format).toBe("github-token");
      expect(hit?.snippet, format).not.toContain(key);
    }

    // --no-redact keeps the text, but the hit is still reported so
    // --fail-on-secrets can stop the run.
    const raw = pack({ root, header, tree: false, redact: false });
    expect(raw.output).toContain(key);
    expect(raw.secrets.some((secret) => secret.path === "<header>")).toBe(true);
    expect(raw.redactedCount).toBe(0);

    // A placeholder is not a secret and is not rewritten.
    const placeholder = pack({ root, header: "token: <your-token>", tree: false });
    expect(placeholder.output).toContain("<your-token>");
    expect(placeholder.secrets).toEqual([]);
  });

  it("redacts the header in every split part", () => {
    const root = fixture();
    const key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const header = `TASK: rotate ${key}`;
    const full = pack({ root, tree: false, maxTokens: 20_000 });
    const parts = splitPack(full.files, { root, maxTokens: 80, header, tree: false });
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) {
      expect(part.output).not.toContain(key);
      expect(part.output.startsWith("TASK: rotate [REDACTED]")).toBe(true);
    }
    // The explicit opt-out reaches the parts too.
    const rawParts = splitPack(full.files, {
      root,
      maxTokens: 80,
      header,
      tree: false,
      redact: false,
    });
    expect(rawParts[0].output.startsWith(header)).toBe(true);
  });

  it("keeps the rendered output within the budget, tree included", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-budget-"));
    mkdirSync(join(dir, "src"));
    for (let i = 0; i < 120; i += 1) {
      writeFileSync(
        join(dir, "src", `file-with-a-longish-name-${i}.ts`),
        "export const x = 1;\n",
      );
    }
    for (const format of ["markdown", "xml", "json"] as const) {
      const result = pack({ root: dir, maxTokens: 600, format });
      expect(result.tokens).toBeLessThanOrEqual(600);
      expect(result.files.length + result.dropped.length).toBeGreaterThan(0);
    }
  });

  it("keeps a small file instead of returning an empty pack at a tight boundary", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-boundary-"));
    mkdirSync(join(dir, "src"));
    // The big file is optimistically kept, then the real render no longer
    // fits and the trim removes it. The small file was dropped earlier and
    // used to be lost, even though it fits many times over.
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n".repeat(100));
    writeFileSync(join(dir, "b.ts"), "x\n");
    for (let maxTokens = 700; maxTokens <= 800; maxTokens += 1) {
      const result = pack({ root: dir, maxTokens });
      const smallAlone = pack({ root: dir, maxTokens, onlyPaths: ["b.ts"] });
      if (smallAlone.tokens <= maxTokens) {
        expect(result.files.length, `maxTokens=${maxTokens}`).toBeGreaterThan(0);
      }
      expect(result.tokens).toBeLessThanOrEqual(maxTokens);
    }
  });

  it("throws for a missing root", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "ctxpack-missing-")), "nope");
    expect(() => pack({ root: missing })).toThrow(/root does not exist/);
  });

  it("rejects invalid library options", () => {
    const root = fixture();
    expect(() => pack({ root, maxTokens: Number.NaN })).toThrow(/maxTokens/);
    expect(() => pack({ root, maxTokens: 0 })).toThrow(/maxTokens/);
    expect(() => pack({ root, format: "yaml" as never })).toThrow(/format/);
  });

  it("strips characters that are invalid in XML", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-xml-"));
    writeFileSync(join(dir, "note.txt"), "hello\u0001world\n");
    const result = pack({ root: dir, format: "xml", tree: false });
    expect(result.output).toContain("helloworld");
    expect(result.output).not.toContain("\u0001");
  });

  it("never packs paths passed as skipPaths", () => {
    const root = fixture();
    const out = join(root, "prompt.md");
    writeFileSync(out, "# previous pack\n");
    const result = pack({ root, skipPaths: [out], tree: false, maxTokens: 20_000 });
    expect(result.files.map((file) => file.path)).not.toContain("prompt.md");
    expect(result.output).not.toContain("# previous pack");
    // A skip wins over an explicit include whitelist.
    const included = walkFiles({ root, include: ["prompt.md"], skipPaths: [out] });
    expect(included).toEqual([]);
  });
});

describe("cli", () => {
  it("prints help and version", () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (msg?: unknown) => {
      logs.push(String(msg ?? ""));
    };
    expect(run(["--help"])).toBe(0);
    expect(run(["-h"])).toBe(0);
    expect(run(["--version"])).toBe(0);
    expect(run(["-v"])).toBe(0);
    expect(run(["mcp", "--help"])).toBe(0);
    console.log = orig;
    expect(logs.join("\n")).toContain("ctxpack");
    expect(logs.join("\n")).toContain(packageVersion());
    expect(logs.join("\n")).toContain("Model Context Protocol");
    expect(logs.join("\n")).toContain("pack_context");
  });

  it("explains that mcp must be run as a server", () => {
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run(["mcp"]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("stdio server");
  });

  it("dry-run writes nothing to stdout", () => {
    const root = fixture();
    const origErr = console.error;
    const errors: string[] = [];
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    expect(run([root, "--dry-run", "--verbose"])).toBe(0);
    console.error = origErr;
    expect(errors.join("\n")).toContain("dry-run");
    expect(errors.join("\n")).toContain("keep");
  });

  it("escapes control characters in the verbose keep and skip lines", () => {
    const root = mkdtempSync(join(tmpdir(), "ctxpack-verbose-name-"));
    writeFileSync(join(root, "weird\nname.txt"), "x\n");
    writeFileSync(join(root, "evil\nskip.txt"), "y\n");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "--dry-run", "--verbose", "--ignore", "evil?skip.txt"]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(0);
    expect(errors.some((line) => line.startsWith("keep    weird\\nname.txt  tokens≈"))).toBe(true);
    expect(
      errors.some((line) => line.startsWith("skip    evil\\nskip.txt  (ignored by evil?skip.txt)")),
    ).toBe(true);
    // One entry is one line: the name was not split at the newline.
    expect(errors.some((line) => line.startsWith("name.txt"))).toBe(false);
    expect(errors.some((line) => line.startsWith("skip.txt"))).toBe(false);
  });

  it("escapes control characters in error messages", () => {
    const capture = (argv: string[]): { code: number; text: string } => {
      const errors: string[] = [];
      const origErr = console.error;
      console.error = (msg?: unknown) => {
        errors.push(String(msg ?? ""));
      };
      let code: number;
      try {
        code = run(argv);
      } finally {
        console.error = origErr;
      }
      return { code, text: errors.join("\n") };
    };

    // A config key is quoted back by the loader.
    const configured = mkdtempSync(join(tmpdir(), "ctxpack-error-config-"));
    writeFileSync(
      join(configured, "ctxpack.config.json"),
      JSON.stringify({ "evil\u001b]0;title\u0007": true }),
    );
    const config = capture([configured]);
    expect(config.code).toBe(1);
    expect(config.text).toContain('unknown option "evil\\u001b]0;title\\u0007"');
    expect(config.text).not.toContain("\u001b");
    expect(config.text).not.toContain("\u0007");

    // A file name from the command line (or a config) is echoed in an I/O error.
    const root = mkdtempSync(join(tmpdir(), "ctxpack-error-ignore-"));
    writeFileSync(join(root, "a.txt"), "x\n");
    const missing = capture([root, "--no-config", "--ignore-file", "missing\u001b[31m.txt"]);
    expect(missing.code).toBe(1);
    expect(missing.text).toContain("missing\\u001b[31m.txt");
    expect(missing.text).not.toContain("\u001b");
  });

  it("reads extra ignore globs from --ignore-file", () => {
    const root = fixture();
    const file = join(root, "ctx.ignore");
    const capture = (argv: string[]): { code: number; errors: string } => {
      const errors: string[] = [];
      const origErr = console.error;
      console.error = (msg?: unknown) => {
        errors.push(String(msg ?? ""));
      };
      let code: number;
      try {
        code = run(argv);
      } finally {
        console.error = origErr;
      }
      return { code, errors: errors.join("\n") };
    };

    writeFileSync(file, "# generated\nsrc/**\n");
    const filtered = capture([root, "--ignore-file", file, "--dry-run", "--verbose"]);
    expect(filtered.code).toBe(0);
    expect(filtered.errors).not.toContain("keep    src/index.ts");
    expect(filtered.errors).toContain("keep    README.md");

    // --ignore keeps the last word, so its negation can bring a file back.
    const negated = capture([
      root,
      "--ignore-file",
      file,
      "--ignore",
      "!src/index.ts",
      "--dry-run",
      "--verbose",
    ]);
    expect(negated.code).toBe(0);
    expect(negated.errors).toContain("keep    src/index.ts");

    const missing = capture([root, "--ignore-file", join(root, "missing.ignore")]);
    expect(missing.code).toBe(1);
    expect(missing.errors).toContain("cannot read ignore file");

    // An ignore file can hold more lines than the engine accepts as call
    // arguments; a spread would throw before the first rule is compiled.
    const huge = join(mkdtempSync(join(tmpdir(), "ctxpack-ignore-huge-")), "huge.ignore");
    writeFileSync(
      huge,
      Array.from({ length: 200_000 }, (_, i) => `# comment ${i}`).join("\n") + "\n",
    );
    const hugeRun = capture([root, "--ignore-file", huge, "--dry-run"]);
    expect(hugeRun.code).toBe(0);
  });

  it("passes --header to the pack and to every split part", () => {
    const root = fixture();
    const chunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(run([root, "--header", "TASK: review this", "--no-tree"])).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(chunks.join("").startsWith("TASK: review this")).toBe(true);

    const out = join(root, "series.md");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    try {
      expect(run([root, "--header", "TASK: review", "--split-tokens", "40", "-o", out])).toBe(0);
    } finally {
      console.error = origErr;
    }
    expect(errors.join("\n")).toContain("split  parts=");
    const firstPart = readFileSync(join(root, "series.1.md"), "utf8");
    expect(firstPart.startsWith("TASK: review")).toBe(true);
  });

  it("redacts a header and fails on it with --fail-on-secrets", () => {
    const root = mkdtempSync(join(tmpdir(), "ctxpack-header-cli-"));
    writeFileSync(join(root, "main.ts"), "export const ok = 1;\n");
    const key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const chunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(run([root, "--header", `note ${key}`, "--no-tree"])).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(chunks.join("")).not.toContain(key);
    expect(chunks.join("")).toContain("[REDACTED]");

    // --fail-on-secrets stops on a header hit even though it was redacted.
    const origErr = console.error;
    console.error = () => {};
    let code: number;
    try {
      code = run([root, "--header", `note ${key}`, "--fail-on-secrets", "--dry-run"]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(1);
  });

  it("lists dropped files with --verbose under a tight budget", () => {
    const root = fixture();
    const origErr = console.error;
    const errors: string[] = [];
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "--dry-run", "--verbose", "--max-tokens", "40"]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(0);
    expect(errors.join("\n")).toContain("drop");
  });

  it("lists skipped paths with their reasons under --verbose", () => {
    const root = fixture();
    const origErr = console.error;
    const errors: string[] = [];
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "--dry-run", "--verbose"]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(0);
    const log = errors.join("\n");
    expect(log).toContain("skip    node_modules  (ignored by node_modules/)");
    expect(log).toContain("skip    secret.txt  (ignored by secret.txt)");
    expect(log).toContain("skip    pkg/generated.ts  (ignored by generated.ts)");
    expect(log).toContain("skip    .env  (ignored by .env)");
  });

  it("writes a JSON summary file with counts and kept paths", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-summary-"));
    const out = join(dir, "prompt.md");
    const summaryFile = join(dir, "summary.json");
    const origErr = console.error;
    console.error = () => {};
    const code = run([root, "-o", out, "--summary", summaryFile]);
    console.error = origErr;
    expect(code).toBe(0);
    const parsed = JSON.parse(readFileSync(summaryFile, "utf8"));
    expect(parsed.files).toBeGreaterThan(0);
    expect(typeof parsed.tokens).toBe("number");
    expect(parsed.kept.some((f: { path: string }) => f.path === "src/index.ts")).toBe(true);
    expect(parsed.kept.every((f: { path: string }) => typeof f.path === "string")).toBe(true);
  });

  it("does not pack its own output or summary on a re-run", () => {
    const root = fixture();
    const out = join(root, "prompt.md");
    const summary = join(root, "summary.json");
    const origErr = console.error;
    console.error = () => {};
    try {
      expect(run([root, "-o", out, "--summary", summary])).toBe(0);
      expect(run([root, "-o", out, "--summary", summary])).toBe(0);
    } finally {
      console.error = origErr;
    }
    const packed = readFileSync(out, "utf8");
    expect(packed).not.toContain("## prompt.md");
    expect(packed).not.toContain("## summary.json");
    expect(packed).toContain("## src/index.ts");
    const stats = JSON.parse(readFileSync(summary, "utf8"));
    expect(stats.kept.some((f: { path: string }) => f.path === "prompt.md")).toBe(false);
    expect(stats.kept.some((f: { path: string }) => f.path === "summary.json")).toBe(false);
  });

  it("rejects options without a value", () => {
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let codes: number[] = [];
    try {
      codes = [
        run([".", "-o"]),
        run([".", "--max-tokens"]),
        run([".", "--format"]),
        run([".", "--ignore"]),
        run([".", "--ignore-file"]),
        run([".", "--include"]),
        run([".", "--summary"]),
        run([".", "--max-file-bytes"]),
      ];
    } finally {
      console.error = origErr;
    }
    expect(codes).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    expect(errors.join("\n")).toContain("requires a value");
  });

  it("rejects a flag-like token as an option value", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-flagvalue-"));
    const cwd = process.cwd();
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      process.chdir(dir);
      code = run([root, "-o", "--dry-run"]);
    } finally {
      process.chdir(cwd);
      console.error = origErr;
    }
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("-o requires a value");
    expect(existsSync(join(dir, "--dry-run"))).toBe(false);
  });

  it("fails on a missing root instead of writing an empty pack", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "ctxpack-missing-")), "nope");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    const code = run([missing]);
    console.error = origErr;
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("root does not exist");
  });

  it("does not write the summary file during a dry run", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-dry-"));
    const summary = join(dir, "summary.json");
    const origErr = console.error;
    console.error = () => {};
    const code = run([root, "--dry-run", "--summary", summary]);
    console.error = origErr;
    expect(code).toBe(0);
    expect(existsSync(summary)).toBe(false);
  });

  it("honours --max-file-bytes and rejects invalid values", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-maxbytes-"));
    const out = join(dir, "prompt.md");
    const origErr = console.error;
    console.error = () => {};
    const code = run([root, "--max-file-bytes", "12", "-o", out]);
    const bad = run([root, "--max-file-bytes", "nope"]);
    const zero = run([root, "--max-file-bytes", "0"]);
    console.error = origErr;
    expect(code).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("[truncated by ctxpack]");
    expect(bad).toBe(1);
    expect(zero).toBe(1);
  });

  it("rejects unknown options and invalid values", () => {
    const root = fixture();
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let codes: number[];
    try {
      codes = [
        run([root, "--bogus"]),
        run([root, "--format", "yaml"]),
        run([root, "--max-tokens", "abc"]),
        run([root, "--max-tokens", "0"]),
      ];
    } finally {
      console.error = origErr;
    }
    expect(codes).toEqual([1, 1, 1, 1]);
    expect(errors.join("\n")).toContain("Unknown option: --bogus");
    expect(errors.join("\n")).toContain("--format must be");
    expect(errors.join("\n")).toContain("--max-tokens must be");
  });

  it("prints the pack to stdout and warns about unredacted secrets", () => {
    const root = fixture();
    const chunks: string[] = [];
    const errors: string[] = [];
    const origWrite = process.stdout.write;
    const origErr = console.error;
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "--no-redact", "--no-tree"]);
    } finally {
      process.stdout.write = origWrite;
      console.error = origErr;
    }
    expect(code).toBe(0);
    expect(chunks.join("")).toContain("sk-abcdefghijklmnopqrstuvwxyz1234567890ab");
    expect(errors.join("\n")).toContain("secret-like string(s) left in output");
  });

  it("prints the summary to stderr on a TTY", () => {
    const root = fixture();
    const errors: string[] = [];
    const origErr = console.error;
    const origWrite = process.stdout.write;
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      expect(run([root, "--no-tree"])).toBe(0);
    } finally {
      process.stdout.write = origWrite;
      console.error = origErr;
      if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
    expect(errors.join("\n")).toContain("files=");
  });

  it("fails on secrets only when --fail-on-secrets is set", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-fail-secrets-"));
    const out = join(dir, "out.md");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let codes: number[];
    try {
      codes = [
        run([root, "-o", out]),
        run([root, "-o", out, "--fail-on-secrets"]),
        run([root, "-o", out, "--fail-on-secrets", "--no-fail-on-secrets"]),
        run([root, "--dry-run", "--fail-on-secrets"]),
      ];
    } finally {
      console.error = origErr;
    }
    expect(codes).toEqual([0, 1, 0, 1]);
    expect(errors.join("\n")).toContain("--fail-on-secrets");

    const clean = mkdtempSync(join(tmpdir(), "ctxpack-clean-"));
    writeFileSync(join(clean, "README.md"), "# clean\n");
    const origCleanErr = console.error;
    console.error = () => {};
    let cleanCode: number;
    try {
      cleanCode = run([clean, "-o", join(dir, "clean.md"), "--fail-on-secrets"]);
    } finally {
      console.error = origCleanErr;
    }
    expect(cleanCode).toBe(0);
  });

  it("accepts the root after other flags and forwards include/ignore", () => {
    const root = fixture();
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let codes: number[];
    try {
      codes = [
        run(["--dry-run", "--verbose", root, "--include", "src/**"]),
        run(["--dry-run", "--verbose", root, "--include", "src/**", "--ignore", "src/index.ts"]),
      ];
    } finally {
      console.error = origErr;
    }
    expect(codes).toEqual([0, 0]);
    const lines = errors.join("\n");
    expect(lines).toContain("keep    src/index.ts");
    // The ignore glob filters the walker, so the second run keeps nothing.
    expect(lines.split("keep    ").length - 1).toBe(1);
  });

  it("does not warn about secrets in files dropped by the budget", () => {
    const root = mkdtempSync(join(tmpdir(), "ctxpack-dropped-secret-"));
    writeFileSync(
      join(root, "big.ts"),
      `const k = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n${"export const x = 1;\n".repeat(500)}`,
    );
    const out = join(mkdtempSync(join(tmpdir(), "ctxpack-dropped-out-")), "out.md");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "--no-redact", "--max-tokens", "100", "--no-tree", "-o", out]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(0);
    // The fixture really was dropped: nothing secret reached the output file.
    expect(readFileSync(out, "utf8")).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234567890ab");
    expect(errors.join("\n")).not.toContain("left in output");
  });

  it("rejects --out and --summary pointing at the same file", () => {
    const root = fixture();
    const same = join(mkdtempSync(join(tmpdir(), "ctxpack-same-out-")), "same.md");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "-o", same, "--summary", same]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("must point at different files");
    // Nothing was written: the pack is not replaced by the summary.
    expect(existsSync(same)).toBe(false);
  });

  it("rejects --out and --summary that are one file through a link", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-same-link-"));
    const real = join(dir, "real.md");
    const dangling = join(dir, "dangling.md");
    symlinkSync("real.md", dangling);
    const hard = join(dir, "hard.md");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let codes: number[];
    try {
      // A dangling link to the output, an existing link, and a hard link.
      codes = [run([root, "-o", real, "--summary", dangling])];
      writeFileSync(real, "existing\n");
      codes.push(run([root, "-o", real, "--summary", dangling]));
      linkSync(real, hard);
      codes.push(run([root, "-o", real, "--summary", hard]));
    } finally {
      console.error = origErr;
    }
    expect(codes).toEqual([1, 1, 1]);
    expect(errors.filter((line) => line.includes("must point at different files"))).toHaveLength(3);
    // The pack was never replaced by the summary.
    expect(readFileSync(real, "utf8")).toBe("existing\n");
  });

  it("writes a summary through a link to a different file", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-summary-link-"));
    const out = join(dir, "ctx.md");
    const summary = join(dir, "summary.json");
    symlinkSync("summary.json", join(dir, "summary-link.json"));
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "-o", out, "--summary", join(dir, "summary-link.json")]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("# Context pack");
    expect(JSON.parse(readFileSync(summary, "utf8")).files).toBeGreaterThan(0);
  });

  it("reports write errors instead of throwing", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-write-"));
    const blocker = join(dir, "file.txt");
    writeFileSync(blocker, "not a directory");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let code: number;
    try {
      code = run([root, "-o", join(blocker, "out.md")]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("cannot write");
  });

  it("--no-default-ignores lets --include reach a default-ignored path", () => {
    const root = fixture();
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let codes: number[];
    try {
      codes = [
        run([root, "--dry-run", "--verbose", "--include", "node_modules/**"]),
        run([
          root,
          "--dry-run",
          "--verbose",
          "--include",
          "node_modules/**",
          "--no-default-ignores",
        ]),
        run([
          root,
          "--dry-run",
          "--verbose",
          "--include",
          "node_modules/**",
          "--no-default-ignores",
          "--default-ignores",
        ]),
      ];
    } finally {
      console.error = origErr;
    }
    expect(codes).toEqual([0, 0, 0]);
    expect(errors.join("\n")).toContain("keep    node_modules/left-pad/index.js");
    expect(errors.join("\n").split("keep    node_modules/").length - 1).toBe(1);
  });

  it("does not write the summary when the main output write fails", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-summary-fail-"));
    const blocker = join(dir, "file.txt");
    writeFileSync(blocker, "not a directory");
    const summary = join(dir, "summary.json");
    const origErr = console.error;
    console.error = () => {};
    let code: number;
    try {
      code = run([root, "-o", join(blocker, "out.md"), "--summary", summary]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(1);
    expect(existsSync(summary)).toBe(false);
  });

  it("accepts --flag=value and -- before a dash path", () => {
    const root = fixture();
    const out = join(mkdtempSync(join(tmpdir(), "ctxpack-inline-")), "inline.md");
    const origErr = console.error;
    console.error = () => {};
    let codes: number[];
    try {
      codes = [
        run([root, "--max-tokens=20000", `--out=${out}`]),
        run([root, "--dry-run", "--include=src/**"]),
      ];
    } finally {
      console.error = origErr;
    }
    expect(codes).toEqual([0, 0]);
    expect(readFileSync(out, "utf8")).toContain("src/index.ts");

    const dash = mkdtempSync(join(tmpdir(), "ctxpack-dash-"));
    mkdirSync(join(dash, "-dash"));
    writeFileSync(join(dash, "-dash", "a.txt"), "x\n");
    const cwd = process.cwd();
    console.error = () => {};
    let code: number;
    try {
      process.chdir(dash);
      code = run(["--dry-run", "--", "-dash"]);
    } finally {
      process.chdir(cwd);
      console.error = origErr;
    }
    expect(code).toBe(0);
  });

  it("rejects empty inline values, values on booleans, and a second path", () => {
    const root = fixture();
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    let codes: number[];
    try {
      codes = [
        run([root, "--out="]),
        run([root, "--dry-run=true"]),
        run([root, "--bogus=1"]),
        run([root, root]),
      ];
    } finally {
      console.error = origErr;
    }
    expect(codes).toEqual([1, 1, 1, 1]);
    const message = errors.join("\n");
    expect(message).toContain("--out requires a value");
    expect(message).toContain("--dry-run does not take a value");
    expect(message).toContain("Unknown option: --bogus");
    expect(message).toContain("unexpected argument");
  });
});

describe("buildTree", () => {
  it("renders nested paths as an indented tree", () => {
    const tree = buildTree(["README.md", "src/index.ts", "src/lib/a.ts"]);
    expect(tree).toContain("README.md");
    expect(tree).toContain("src");
    expect(tree).toContain("index.ts");
    expect(tree).toContain("lib");
    expect(tree).toContain("a.ts");
  });

  it("treats __proto__ and constructor as ordinary path segments", () => {
    const prototypeKeys = Object.getOwnPropertyNames(Object.prototype);
    const tree = buildTree([
      "__proto__/polluted.txt",
      "constructor/evil.txt",
      "prototype/also.txt",
      "hasOwnProperty/own.txt",
    ]);
    expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(prototypeKeys);
    expect(Object.prototype).not.toHaveProperty("polluted.txt");
    expect(Object.prototype).not.toHaveProperty("also.txt");
    expect(Object).not.toHaveProperty("evil.txt");
    expect(tree).toContain("__proto__");
    expect(tree).toContain("polluted.txt");
    expect(tree).toContain("constructor");
    expect(tree).toContain("evil.txt");
    expect(tree).toContain("hasOwnProperty");
    expect(tree).toContain("own.txt");
  });

  it("escapes control characters so one entry stays one line", () => {
    const tree = buildTree(["weird\nname.txt", "tab\tname.txt", "src/c\rr.ts"]);
    expect(tree).toContain("weird\\nname.txt");
    expect(tree).toContain("tab\\tname.txt");
    expect(tree).toContain("c\\rr.ts");
    // src + its file + the two root files: four lines, no entry split in two.
    expect(tree.split("\n")).toHaveLength(4);
  });
});

describe("walkFiles include globs", () => {
  it("filters with single-star and directory globs", () => {
    const root = fixture();
    const single = walkFiles({ root, include: ["src/*.ts"] }).map((file) => file.path);
    expect(single).toContain("src/index.ts");
    expect(single).not.toContain("README.md");
    const directory = walkFiles({ root, include: ["pkg/**"] }).map((file) => file.path);
    expect(directory).toContain("pkg/keep.ts");
  });
});

describe("examples/demo", () => {
  it("packs the documented fixture deterministically", () => {
    const demo = fileURLToPath(new URL("../examples/demo", import.meta.url));
    // The fixture itself must keep the files the demo claims to demonstrate,
    // even though they are ignored (they are committed with `git add -f`).
    for (const path of ["dist/bundle.js", "debug.log", "src/types.generated.ts"]) {
      expect(existsSync(join(demo, path))).toBe(true);
    }
    const root = join(mkdtempSync(join(tmpdir(), "ctxpack-demo-")), "demo");
    // Copy outside the repository so the enclosing project's own ignore
    // rules cannot change what the fixture demonstrates.
    cpSync(demo, root, { recursive: true });

    const result = pack({ root, maxTokens: 100_000 });
    const kept = result.files.map((file) => file.path).sort();
    expect(kept).toContain("README.md");
    expect(kept).toContain("package.json");
    expect(kept).toContain("src/greet.ts");
    expect(kept).toContain("src/greet.test.ts");
    expect(kept).toContain("src/index.ts");
    // Root .gitignore, nested src/.gitignore, and the built-in defaults.
    expect(kept).not.toContain("dist/bundle.js");
    expect(kept).not.toContain("debug.log");
    expect(kept).not.toContain("src/types.generated.ts");

    // Same tree, same bytes: ordering and ranking are deterministic.
    expect(pack({ root, maxTokens: 100_000 }).output).toBe(result.output);
  });
});

describe("broken pipe", () => {
  it("exits quietly on EPIPE and rethrows other stream errors", () => {
    const stream = new EventEmitter();
    const codes: number[] = [];
    trapBrokenPipe(stream, (code) => codes.push(code));
    stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(codes).toEqual([0]);
    expect(() => stream.emit("error", new Error("boom"))).toThrow("boom");
  });
});

describe("pack secret accounting", () => {
  it("reports secrets and redactions only for files in the output", () => {
    const root = mkdtempSync(join(tmpdir(), "ctxpack-secret-budget-"));
    const secret = 'const k = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n';
    writeFileSync(join(root, "a-small.ts"), secret);
    writeFileSync(join(root, "big.ts"), secret + "export const x = 1;\n".repeat(2000));
    const result = pack({ root, maxTokens: 150, tree: false });
    expect(result.files.map((file) => file.path)).toContain("a-small.ts");
    expect(result.dropped.map((file) => file.path)).toContain("big.ts");
    expect(result.secrets.map((hit) => hit.path)).toEqual(["a-small.ts"]);
    expect(result.redactedCount).toBe(1);
  });
});

describe("splitPack", () => {
  const entry = (path: string, content: string): PackedFile => ({
    path,
    tokens: estimateTokens(content),
    size: content.length,
    truncated: false,
    content,
    kept: true,
  });

  it("keeps every file once, in rank order, and each part is maximal", () => {
    const root = fixture();
    const packed = pack({ root, maxTokens: 1_000_000 });
    const budget = 60;
    const parts = splitPack(packed.files, { root, maxTokens: budget });

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((part) => part.index)).toEqual(parts.map((_, index) => index + 1));
    expect(parts.flatMap((part) => part.files.map((file) => file.path))).toEqual(
      packed.files.map((file) => file.path),
    );
    for (const part of parts) {
      expect(part.files.length).toBeGreaterThan(0);
      expect(part.output).toContain("# Context pack");
      for (const file of part.files) expect(part.output).toContain(`## ${file.path}`);
      // A part with a single file may overflow; anything larger must fit.
      if (part.files.length > 1) expect(part.tokens).toBeLessThanOrEqual(budget);
      // Only its own files appear in its tree.
      expect(part.tree).toBe(buildTree(part.files.map((file) => file.path)));
    }
    // Maximal: the next file does not fit into the previous part.
    for (let index = 0; index + 1 < parts.length; index += 1) {
      const combined = [...parts[index].files, parts[index + 1].files[0]];
      expect(splitPack(combined, { root, maxTokens: budget })).toHaveLength(2);
    }
  });

  it("emits one header-only part for an empty pack and one part for a single huge file", () => {
    const root = "/repo";
    const empty = splitPack([], { root, maxTokens: 10 });
    expect(empty).toHaveLength(1);
    expect(empty[0].files).toEqual([]);
    expect(empty[0].output).toContain("# Context pack");

    const huge = [entry("huge.ts", "export const x = 1;\n".repeat(10_000))];
    const parts = splitPack(huge, { root, maxTokens: 10 });
    expect(parts).toHaveLength(1);
    expect(parts[0].files.map((file) => file.path)).toEqual(["huge.ts"]);
    expect(parts[0].tokens).toBeGreaterThan(10);
  });

  it("renders every part as valid json and xml without a tree", () => {
    const root = fixture();
    const packed = pack({ root, maxTokens: 1_000_000 });
    for (const format of ["json", "xml"] as const) {
      const parts = splitPack(packed.files, { root, maxTokens: 60, format, tree: false });
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) {
        expect(part.tree).toBe("");
        if (format === "json") {
          const parsed = JSON.parse(part.output);
          expect(parsed.files.map((file: { path: string }) => file.path)).toEqual(
            part.files.map((file) => file.path),
          );
        } else {
          expect(part.output.startsWith("<context")).toBe(true);
          expect(part.output).not.toContain("<tree>");
        }
      }
    }
  });

  it("renders a bounded amount per part when the files are large", () => {
    // Every file overflows the budget, so every part holds exactly one. The
    // old search probed half of the remainder for every part (quadratic); the
    // exponential probe renders a single file before giving up.
    const content = "const value = 1;\n".repeat(1250);
    const files: PackedFile[] = Array.from({ length: 40 }, (_, index) => ({
      path: `src/file${String(index).padStart(2, "0")}.ts`,
      tokens: estimateTokens(content),
      size: content.length,
      truncated: false,
      content,
      kept: true,
    }));
    const started = performance.now();
    const parts = splitPack(files, { root: ".", maxTokens: 100, tree: false });
    const elapsed = performance.now() - started;
    expect(parts).toHaveLength(files.length);
    expect(parts.every((part) => part.files.length === 1)).toBe(true);
    // Generous on purpose: the suite runs 23 files in parallel, so a loaded
    // machine can be several times slower. The old quadratic search took
    // minutes here, which this still catches.
    expect(elapsed).toBeLessThan(30_000);
  }, 120_000);

  it("rejects a bad budget or format", () => {
    for (const maxTokens of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => splitPack([], { root: ".", maxTokens })).toThrow(/positive number/);
    }
    expect(() =>
      splitPack([], { root: ".", maxTokens: 10, format: "yaml" as never }),
    ).toThrow(/markdown, xml, or json/);
  });
});

describe("split output CLI", () => {
  function quietly<T>(fn: () => T): { value: T; errors: string } {
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    try {
      return { value: fn(), errors: errors.join("\n") };
    } finally {
      console.error = origErr;
    }
  }

  it("writes a numbered series instead of the single output", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-split-cli-"));
    const out = join(dir, "ctx.md");
    const summary = join(dir, "summary.json");
    const { value: code, errors } = quietly(() =>
      run([
        root,
        "-o",
        out,
        "--max-tokens",
        "100000",
        "--split-tokens",
        "60",
        "--summary",
        summary,
      ]),
    );
    expect(code).toBe(0);
    expect(existsSync(out)).toBe(false);

    const names = readdirSync(dir)
      .filter((name) => /^ctx\.\d+\.md$/.test(name))
      .sort((a, b) => a.localeCompare(b));
    expect(names.length).toBeGreaterThan(1);
    const parsed = JSON.parse(readFileSync(summary, "utf8"));
    expect(parsed.parts.map((part: { path: string }) => part.path).sort()).toEqual(
      names.map((name) => join(dir, name)).sort(),
    );
    expect(errors).toContain("split  parts=");
  });

  it("does not pack the parts of its own previous run", () => {
    const root = fixture();
    const out = join(root, "pack.md");
    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "60"]));
    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "60"]));
    const parts = readdirSync(root).filter((name) => /^pack\.\d+\.md$/.test(name));
    expect(parts.length).toBeGreaterThan(1);
    for (const name of parts) {
      expect(readFileSync(join(root, name), "utf8")).not.toContain("## pack.");
    }
  });

  it("does not pack the parts of a previous split into a later single-file run", () => {
    const root = fixture();
    const out = join(root, "pack.md");
    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "40"]));
    const parts = readdirSync(root).filter((name) => /^pack\.\d+\.md$/.test(name));
    expect(parts.length).toBeGreaterThan(1);
    // Shares the series naming scheme, but it is the user's file.
    writeFileSync(join(root, "pack.99.md"), "my own notes\n");

    quietly(() => run([root, "-o", out, "--max-tokens", "100000"]));
    const single = readFileSync(out, "utf8");
    for (const name of parts) {
      expect(single).not.toContain(`## ${name}`);
      // A single-file run leaves the superseded series on disk.
      expect(existsSync(join(root, name))).toBe(true);
    }
    // Only recognized ctxpack output is skipped: a user file is still packed.
    expect(single).toContain("## pack.99.md");
  });

  it("removes the parts of a previous, larger run but not unrelated files", () => {
    const root = fixture();
    const out = join(root, "pack.md");
    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "40"]));
    const first = readdirSync(root).filter((name) => /^pack\.\d+\.md$/.test(name));
    expect(first.length).toBeGreaterThan(1);
    // Shares the series naming scheme, but it is the user's file.
    writeFileSync(join(root, "pack.99.md"), "my own notes\n");

    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "100000"]));
    const second = readdirSync(root).filter((name) => /^pack\.\d+\.md$/.test(name));
    expect(second.sort()).toEqual(["pack.1.md", "pack.99.md"]);
    expect(readFileSync(join(root, "pack.99.md"), "utf8")).toBe("my own notes\n");
  });

  it("keeps a user file that only mentions ctxpack output", () => {
    const root = fixture();
    const out = join(root, "pack.md");
    const mentions = 'Docs: a ctxpack run starts with "# Context pack" and then the tree.\n';
    const attribution = "Generated by [ctxpack] is what the footer says.\n";
    writeFileSync(join(root, "pack.99.md"), mentions);
    writeFileSync(join(root, "pack.98.md"), attribution);
    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "40"]));
    // A file that talks about a ctxpack document is not one: it must not be
    // deleted as a stale part.
    expect(readFileSync(join(root, "pack.99.md"), "utf8")).toBe(mentions);
    expect(readFileSync(join(root, "pack.98.md"), "utf8")).toBe(attribution);
  });

  it("keeps a user file shaped like another generator", () => {
    const root = fixture();
    const out = join(root, "pack.md");
    const json = '{"generator": "other", "files": []}\n';
    const xml = '<context generator="other">\n</context>\n';
    writeFileSync(join(root, "pack.99.md"), json);
    writeFileSync(join(root, "pack.98.md"), xml);
    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "40"]));
    expect(readFileSync(join(root, "pack.99.md"), "utf8")).toBe(json);
    expect(readFileSync(join(root, "pack.98.md"), "utf8")).toBe(xml);
  });

  it("keeps a zero-padded part name, which no run ever writes", () => {
    const root = fixture();
    const out = join(root, "pack.md");
    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "40"]));
    // A part archived under a padded name: partPath never produces it, so it
    // cannot be the tail of a previous series.
    const archived = join(root, "pack.01.md");
    writeFileSync(archived, readFileSync(join(root, "pack.1.md")));
    quietly(() => run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "40"]));
    expect(existsSync(archived)).toBe(true);
  });

  it("rejects an --out or --summary that ends with a separator before writing", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-split-trailing-"));
    const { value: codes } = quietly(() => [
      run([root, "-o", `${join(dir, "ctx")}/`, "--split-tokens", "60"]),
      run([
        root,
        "-o",
        join(dir, "ctx.md"),
        "--split-tokens",
        "60",
        "--summary",
        `${join(dir, "summary")}/`,
      ]),
    ]);
    expect(codes).toEqual([1, 1]);
    // Neither the hidden `.1` of a directory-named series nor a pack was written.
    expect(readdirSync(dir)).toEqual([]);
  });

  it("rejects an --out or --summary that names a directory before writing", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-split-out-dir-"));
    const series = join(dir, "series");
    const summary = join(dir, "summary");
    mkdirSync(series);
    mkdirSync(summary);
    const { value: codes } = quietly(() => [
      // Single pack, split series, and summary all name a file.
      run([root, "-o", series]),
      run([root, "-o", series, "--split-tokens", "60"]),
      run([root, "-o", join(dir, "ctx.md"), "--split-tokens", "60", "--summary", summary]),
    ]);
    expect(codes).toEqual([1, 1, 1]);
    // Nothing beside the directories was written: the split used to create
    // `series.1`, and the summary used to fail only after every part existed.
    expect(readdirSync(dir).sort()).toEqual(["series", "summary"]);
    expect(readdirSync(series)).toEqual([]);
    expect(readdirSync(summary)).toEqual([]);
  });

  it("removes real parts in every format, even behind a header", () => {
    for (const extra of [["--header", "Review this diff."], ["--format", "json"], ["--format", "xml"]]) {
      const root = fixture();
      const out = join(root, "pack.md");
      quietly(() =>
        run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "60", ...extra]),
      );
      expect(
        readdirSync(root).filter((name) => /^pack\.\d+\.md$/.test(name)).length,
      ).toBeGreaterThan(1);
      quietly(() =>
        run([root, "-o", out, "--max-tokens", "100000", "--split-tokens", "100000", ...extra]),
      );
      // The smaller series removed its stale tail; only the part it rewrote
      // is left.
      expect(readdirSync(root).filter((name) => /^pack\.\d+\.md$/.test(name))).toEqual([
        "pack.1.md",
      ]);
    }
  });

  it("plans the series with --dry-run and writes nothing", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-split-dry-"));
    const out = join(dir, "ctx.md");
    const { value: code, errors } = quietly(() =>
      run([root, "-o", out, "--split-tokens", "60", "--dry-run"]),
    );
    expect(code).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
    expect(errors).toMatch(/part 1\/\d+/);
    expect(errors).toContain("dry-run");
  });

  it("rejects a bad or unusable split budget and a summary that collides", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-split-bad-"));
    const out = join(dir, "ctx.md");
    const { value: codes } = quietly(() => [
      run([root, "--split-tokens", "60"]),
      run([root, "-o", out, "--split-tokens", "abc"]),
      run([root, "-o", out, "--split-tokens", "0"]),
      run([root, "-o", out, "--split-tokens", "60", "--summary", join(dir, "ctx.1.md")]),
    ]);
    expect(codes).toEqual([1, 1, 1, 1]);
  });

  it("rejects a summary that links to a split part", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-split-link-"));
    symlinkSync("ctx.1.md", join(dir, "summary.md"));
    const { value: code } = quietly(() =>
      run([
        root,
        "-o",
        join(dir, "ctx.md"),
        "--split-tokens",
        "60",
        "--summary",
        join(dir, "summary.md"),
      ]),
    );
    expect(code).toBe(1);
    // Nothing was written: no part, no single output, no summary.
    expect(readdirSync(dir)).toEqual(["summary.md"]);
  });

  it("refuses to overwrite a user file as a split part", () => {
    const root = fixture();
    const userFile = join(root, "ctx.1.md");
    const notes = "user notes that must survive\n";
    writeFileSync(userFile, notes);
    const { value: code, errors } = quietly(() =>
      run([root, "-o", join(root, "ctx.md"), "--max-tokens", "100000", "--split-tokens", "60"]),
    );
    expect(code).toBe(1);
    expect(errors).toContain("refusing to write");
    // The user file is untouched and no other part was written: every target
    // is checked before the first write.
    expect(readFileSync(userFile, "utf8")).toBe(notes);
    expect(existsSync(join(root, "ctx.2.md"))).toBe(false);
  });

  it("refuses a split part that is a directory", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-split-part-dir-"));
    mkdirSync(join(dir, "ctx.1.md"));
    const { value: code, errors } = quietly(() =>
      run([root, "-o", join(dir, "ctx.md"), "--max-tokens", "100000", "--split-tokens", "60"]),
    );
    expect(code).toBe(1);
    expect(errors).toContain("refusing to write");
  });

  it("rewrites its own parts on a second run", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-split-rerun-"));
    const out = join(dir, "ctx.md");
    const argv = [root, "-o", out, "--max-tokens", "100000", "--split-tokens", "60"];
    const { value: codes } = quietly(() => [run(argv), run(argv)]);
    expect(codes).toEqual([0, 0]);
  });

  it("reads splitTokens from the config file", () => {
    const root = fixture();
    writeFileSync(
      join(root, "ctxpack.config.json"),
      JSON.stringify({ out: "ctx.md", splitTokens: 60 }),
    );
    const { value: code } = quietly(() => run([root]));
    expect(code).toBe(0);
    expect(readdirSync(root).filter((name) => /^ctx\.\d+\.md$/.test(name)).length).toBeGreaterThan(
      1,
    );
  });
});

describe("output paths that are hard links", () => {
  function quietly<T>(fn: () => T): { value: T; errors: string } {
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg ?? ""));
    };
    try {
      return { value: fn(), errors: errors.join("\n") };
    } finally {
      console.error = origErr;
    }
  }

  it("rejects an --out that is a hard link to a packed file", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-hard-out-"));
    const source = join(root, "pkg", "keep.ts");
    const out = join(dir, "out.md");
    linkSync(source, out);
    const { value: code, errors } = quietly(() => run([root, "-o", out]));
    expect(code).toBe(1);
    expect(errors).toContain("hard link");
    // Neither name changed: the check runs before anything is written.
    expect(readFileSync(source, "utf8")).toBe("export const keep = 1;\n");
    expect(readFileSync(out, "utf8")).toBe("export const keep = 1;\n");
    expect(statSync(out).nlink).toBe(2);
  });

  it("rejects a --summary that is a hard link", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-hard-summary-"));
    const source = join(dir, "precious.txt");
    writeFileSync(source, "precious notes\n");
    const summary = join(dir, "summary.json");
    linkSync(source, summary);
    const out = join(dir, "ctx.md");
    const { value: code, errors } = quietly(() => run([root, "-o", out, "--summary", summary]));
    expect(code).toBe(1);
    expect(errors).toContain("hard link");
    expect(readFileSync(source, "utf8")).toBe("precious notes\n");
    // The pack was not written either: every output is checked first.
    expect(existsSync(out)).toBe(false);
  });

  it("rejects a split part that is a hard link", () => {
    const root = fixture();
    const dir = mkdtempSync(join(tmpdir(), "ctxpack-hard-part-"));
    const source = join(dir, "notes.txt");
    writeFileSync(source, "user notes\n");
    linkSync(source, join(dir, "ctx.1.md"));
    const { value: code, errors } = quietly(() =>
      run([root, "-o", join(dir, "ctx.md"), "--split-tokens", "60"]),
    );
    expect(code).toBe(1);
    expect(errors).toContain("hard link");
    expect(readFileSync(source, "utf8")).toBe("user notes\n");
    expect(readdirSync(dir).sort()).toEqual(["ctx.1.md", "notes.txt"]);
  });
});
