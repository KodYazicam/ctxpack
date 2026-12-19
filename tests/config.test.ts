import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONFIG_FILE, CONFIG_KEYS, loadConfig, resolveConfigPath } from "../src/config.js";
import { run } from "../src/cli.js";

function fixture(config?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-config-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "index.ts"), "export const n = 1;\n");
  writeFileSync(join(root, "README.md"), "# demo\n");
  if (config !== undefined) {
    writeFileSync(
      join(root, CONFIG_FILE),
      typeof config === "string" ? config : JSON.stringify(config, null, 2),
    );
  }
  return root;
}

function runCaptured(argv: string[]): { code: number; errors: string } {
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
}

describe("config file", () => {
  it("resolves the default file and an explicit path", () => {
    const root = fixture();
    expect(resolveConfigPath(root)).toBeUndefined();
    writeFileSync(join(root, CONFIG_FILE), "{}");
    expect(resolveConfigPath(root)).toBe(join(root, CONFIG_FILE));
    const explicit = join(root, "custom.json");
    expect(resolveConfigPath(root, explicit)).toBe(explicit);
  });

  it("ships a schema whose properties match the accepted keys", () => {
    const schemaPath = fileURLToPath(new URL("../ctxpack.schema.json", import.meta.url));
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      $schema: string;
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(schema.$schema).toContain("2020-12");
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual([...CONFIG_KEYS].sort());

    // The editor view must not be looser than loadConfig(): both of these
    // are rejected by the CLI.
    const header = schema.properties.header as { pattern?: string };
    expect(header.pattern).toBeDefined();
    expect(new RegExp(header.pattern as string).test("   ")).toBe(false);
    expect(new RegExp(header.pattern as string).test("note")).toBe(true);
    expect((schema.properties.$schema as { minLength?: number }).minLength).toBe(1);
  });

  it("exports the shipped schema and package metadata", () => {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { exports: Record<string, unknown>; files: string[] };
    expect(pkg.exports["./ctxpack.schema.json"]).toBe("./ctxpack.schema.json");
    expect(pkg.exports["./package.json"]).toBe("./package.json");
    expect(pkg.files).toContain("ctxpack.schema.json");
  });

  it("parses every supported option", () => {
    const path = join(fixture(), CONFIG_FILE);
    writeFileSync(
      path,
      JSON.stringify({
        $schema: "./ctxpack.schema.json",
        maxTokens: 1000,
        format: "xml",
        out: "a.md",
        summary: "s.json",
        tree: false,
        redact: false,
        failOnSecrets: true,
        defaultIgnores: false,
        include: ["src/**"],
        ignore: ["*.test.ts"],
        ignoreFiles: [".ctxignore"],
        filesFrom: ["files.txt"],
        maxFileBytes: 500,
        splitTokens: 250,
        header: "Review this diff for bugs.",
      }),
    );
    expect(loadConfig(path)).toEqual({
      maxTokens: 1000,
      format: "xml",
      out: "a.md",
      summary: "s.json",
      tree: false,
      redact: false,
      failOnSecrets: true,
      defaultIgnores: false,
      include: ["src/**"],
      ignore: ["*.test.ts"],
      ignoreFiles: [".ctxignore"],
      filesFrom: ["files.txt"],
      maxFileBytes: 500,
      splitTokens: 250,
      header: "Review this diff for bugs.",
    });
  });

  it("accepts a UTF-8 BOM", () => {
    const path = join(fixture(), CONFIG_FILE);
    writeFileSync(path, "\uFEFF" + JSON.stringify({ include: ["src/**"], tree: false }));
    expect(loadConfig(path)).toEqual({ include: ["src/**"], tree: false });
  });

  it("rejects malformed configs with the file name", () => {
    const path = join(fixture(), CONFIG_FILE);
    const cases: Array<[string, RegExp]> = [
      ["not json", /invalid JSON/],
      ["[]", /must contain a JSON object/],
      [JSON.stringify({ nope: 1 }), /unknown option "nope"/],
      [JSON.stringify({ maxTokens: 0 }), /maxTokens must be a positive number/],
      [JSON.stringify({ maxTokens: "1" }), /maxTokens/],
      [JSON.stringify({ format: "yaml" }), /format must be/],
      [JSON.stringify({ tree: "no" }), /tree must be true or false/],
      [JSON.stringify({ failOnSecrets: "yes" }), /failOnSecrets must be true or false/],
      [JSON.stringify({ defaultIgnores: 1 }), /defaultIgnores must be true or false/],
      [JSON.stringify({ include: "src" }), /include must be an array/],
      [JSON.stringify({ include: [""] }), /include must be an array/],
      [JSON.stringify({ out: 1 }), /out must be a non-empty string/],
      [JSON.stringify({ maxFileBytes: 1.5 }), /maxFileBytes must be a positive integer/],
      [JSON.stringify({ splitTokens: 0 }), /splitTokens must be a positive number/],
      [JSON.stringify({ ignoreFiles: "ctx.ignore" }), /ignoreFiles must be an array/],
      [JSON.stringify({ ignoreFiles: [""] }), /ignoreFiles must be an array/],
      [JSON.stringify({ filesFrom: "files.txt" }), /filesFrom must be an array/],
      [JSON.stringify({ filesFrom: [""] }), /filesFrom must be an array/],
      [JSON.stringify({ header: 1 }), /header must be a non-empty string/],
      [JSON.stringify({ header: "   " }), /header must be a non-empty string/],
      [JSON.stringify({ $schema: 1 }), /\$schema must be a non-empty string/],
      [JSON.stringify({ $schema: "" }), /\$schema must be a non-empty string/],
    ];
    for (const [body, message] of cases) {
      writeFileSync(path, body);
      expect(() => loadConfig(path)).toThrow(message);
      expect(() => loadConfig(path)).toThrow(path);
    }
    expect(() => loadConfig(join(path, "missing.json"))).toThrow(/cannot read config/);
  });

  it("applies a project config, including paths relative to it", () => {
    const root = fixture({
      include: ["src/**"],
      format: "json",
      out: "ctx.json",
      tree: false,
      header: "TASK: explain the code",
    });
    const { code } = runCaptured([root]);
    expect(code).toBe(0);
    // The cwd is not the fixture, so this also proves `out` resolves next to
    // the config file rather than the process cwd.
    const parsed = JSON.parse(readFileSync(join(root, "ctx.json"), "utf8"));
    expect(parsed.files.map((file: { path: string }) => file.path)).toEqual(["src/index.ts"]);
    expect(parsed.tree).toBe("");
    expect(parsed.header).toBe("TASK: explain the code");
  });

  it("lets CLI flags override config scalars", () => {
    const root = fixture({ format: "json", out: "ctx.json" });
    const cliOut = join(root, "cli.xml");
    const { code } = runCaptured([root, "--format", "xml", "-o", cliOut]);
    expect(code).toBe(0);
    expect(readFileSync(cliOut, "utf8")).toContain("<context");
    expect(existsSync(join(root, "ctx.json"))).toBe(false);
  });

  it("ignores the config with --no-config and loads another file with --config", () => {
    const root = fixture({ include: ["src/**"] });
    const plain = runCaptured([root, "--no-config", "--dry-run", "--verbose"]);
    expect(plain.code).toBe(0);
    expect(plain.errors).toContain("keep    README.md");

    const alt = join(mkdtempSync(join(tmpdir(), "ctxpack-alt-config-")), "alt.json");
    writeFileSync(alt, JSON.stringify({ include: ["README.md"] }));
    const custom = runCaptured([root, "--config", alt, "--dry-run", "--verbose"]);
    expect(custom.code).toBe(0);
    expect(custom.errors).toContain("keep    README.md");
    expect(custom.errors).not.toContain("keep    src/index.ts");
  });

  it("concatenates include/ignore arrays from config and CLI", () => {
    const root = fixture({ ignore: ["src/**"] });
    const { code, errors } = runCaptured([root, "--dry-run", "--verbose", "--ignore", "README.md"]);
    expect(code).toBe(0);
    expect(errors).not.toContain("keep    src/index.ts");
    expect(errors).not.toContain("keep    README.md");
  });

  it("applies ignoreFiles relative to the config file", () => {
    const root = fixture({ ignoreFiles: ["rules/.ctxignore"] });
    mkdirSync(join(root, "rules"), { recursive: true });
    writeFileSync(join(root, "rules", ".ctxignore"), "# generated\nsrc/**\n");
    const { code, errors } = runCaptured([root, "--dry-run", "--verbose"]);
    expect(code).toBe(0);
    expect(errors).not.toContain("keep    src/index.ts");
    expect(errors).toContain("keep    README.md");
  });

  it.skipIf(process.platform === "darwin" || process.platform === "win32")(
    "reads an ignore file as raw bytes, matching a raw-byte file name",
    () => {
      const root = fixture();
      const ignoreFile = join(root, ".ctxignore");
      writeFileSync(ignoreFile, Buffer.from("raw\xff.txt\n", "latin1"));
      writeFileSync(
        Buffer.concat([Buffer.from(`${root}/`), Buffer.from("raw\xff.txt", "latin1")]),
        "hidden\n",
      );
      writeFileSync(join(root, "raw.txt"), "kept\n");
      const { code, errors } = runCaptured([
        root,
        "--dry-run",
        "--verbose",
        "--ignore-file",
        ignoreFile,
      ]);
      expect(code).toBe(0);
      expect(errors).not.toContain('keep    "raw\\377.txt"');
      expect(errors).toContain("keep    raw.txt");
    },
  );

  it("fails on an unreadable ignore file", () => {
    const root = fixture({ ignoreFiles: ["missing.ignore"] });
    const { code, errors } = runCaptured([root]);
    expect(code).toBe(1);
    expect(errors).toContain("cannot read ignore file");
    expect(errors).toContain("missing.ignore");
  });

  it("can re-enable tree and redaction from the CLI", () => {
    const root = fixture({ tree: false, redact: false });
    writeFileSync(
      join(root, "src", "secret.ts"),
      'const k = "sk-abcdefghijklmnopqrstuvwxyz1234567890ab";\n',
    );
    const out = join(root, "out.md");
    const { code } = runCaptured([root, "--tree", "--redact", "-o", out]);
    expect(code).toBe(0);
    const text = readFileSync(out, "utf8");
    expect(text).toContain("## Repository tree");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234567890ab");
  });

  it("fails the CLI on an invalid config", () => {
    const root = fixture("not json");
    const { code, errors } = runCaptured([root]);
    expect(code).toBe(1);
    expect(errors).toContain("invalid JSON");
    expect(errors).toContain(join(root, CONFIG_FILE));
  });
});
