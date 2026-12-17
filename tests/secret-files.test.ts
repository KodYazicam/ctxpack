import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { pack } from "../src/pack.js";
import { packContext, scanSecrets, statsContext } from "../src/mcp-tools.js";
import { collectStats } from "../src/stats.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-secret-files-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
}

function capture(argv: string[]): { code: number; stdout: string; errors: string } {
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
    code = run(argv);
  } finally {
    process.stdout.write = origWrite;
    console.error = origErr;
  }
  return { code, stdout: chunks.join(""), errors: errors.join("\n") };
}

const SECRET = "DB_PASSWORD=hunter2hunter2\n";

describe("secret-file denylist", () => {
  it("blocks .env even with defaultIgnores false and an explicit include", () => {
    const root = project({ ".env": SECRET, "src/a.ts": "export const a = 1;\n" });

    expect(
      pack({ root, defaultIgnores: false, include: [".env"] }).files.map((file) => file.path),
    ).toEqual([]);
    expect(
      packContext({ root, defaultIgnores: false, include: [".env"] }).result.files.map(
        (file) => file.path,
      ),
    ).toEqual([]);
    expect(statsContext({ root, defaultIgnores: false, include: [".env"] }).files).toBe(0);
    expect(collectStats({ root, defaultIgnores: false, include: [".env"] }).files).toBe(0);
    expect(scanSecrets({ root, defaultIgnores: false, include: [".env"] }).count).toBe(0);

    const cli = capture([
      root,
      "--dry-run",
      "--verbose",
      "--include",
      ".env",
      "--no-default-ignores",
    ]);
    expect(cli.code).toBe(0);
    expect(cli.errors).not.toContain("keep    .env");
    // The reason is visible instead of the file silently vanishing.
    expect(cli.errors).toContain("skip    .env  (secret file)");
  });

  it("blocks a secret file that an ignore negation or include tries to bring back", () => {
    const root = project({ ".env.production": SECRET, "src/a.ts": "export const a = 1;\n" });

    expect(
      pack({ root, extraIgnore: ["!.env.production"] }).files.map((f) => f.path),
    ).not.toContain(".env.production");
    expect(
      pack({ root, defaultIgnores: false, include: ["**"] }).files.map((f) => f.path),
    ).toEqual(["src/a.ts"]);
    expect(
      pack({ root, defaultIgnores: false, include: ["!.env.production"] }).files.map((f) => f.path),
    ).toEqual([]);
  });

  it("blocks every denylisted name and keeps the documented templates and public keys", () => {
    const root = project({
      ".env": SECRET,
      ".env.local": SECRET,
      ".env.production": SECRET,
      ".env.example": "DB_PASSWORD=\n",
      ".env.sample": "DB_PASSWORD=\n",
      ".env.template": "DB_PASSWORD=\n",
      ".envrc": "export DB_PASSWORD=hunter2hunter2\n",
      "id_rsa": SECRET,
      "id_rsa.pub": "ssh-rsa AAAA public\n",
      "id_ed25519": SECRET,
      "id_ecdsa": SECRET,
      "id_dsa": SECRET,
      "server.pem": SECRET,
      "server.key": SECRET,
      "cert.p12": SECRET,
      "AuthKey.p8": SECRET,
      "bundle.pfx": SECRET,
      "key.ppk": SECRET,
      "store.jks": SECRET,
      "app.keystore": SECRET,
      ".npmrc": "//registry.npmjs.org/:_authToken=abcdefgh\n",
      ".netrc": "machine example.com login u password hunter2hunter2\n",
      ".pypirc": "password = hunter2hunter2\n",
      ".pgpass": "db:5432:prod:admin:hunter2hunter2\n",
      ".htpasswd": "admin:$apr1$abcdefgh$0123456789abcdef\n",
      ".git-credentials": "https://user:hunter2hunter2@github.com\n",
      "credentials.json": '{"token": "hunter2hunter2"}\n',
      "src/a.ts": "export const a = 1;\n",
    });
    const paths = pack({ root, defaultIgnores: false, include: ["**"] }).files.map((f) => f.path);
    expect(paths.sort()).toEqual([
      ".env.example",
      ".env.sample",
      ".env.template",
      "id_rsa.pub",
      "src/a.ts",
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "judges a symlink by its target name as well as its own",
    () => {
      const root = project({ ".env": SECRET, "src/a.ts": "export const a = 1;\n" });
      symlinkSync(".env", join(root, "notes.txt"));
      symlinkSync("src/a.ts", join(root, "alias.ts"));

      // The link name is harmless, the target is not: only alias.ts is kept.
      expect(pack({ root, defaultIgnores: false }).files.map((f) => f.path).sort()).toEqual([
        "alias.ts",
        "src/a.ts",
      ]);
      // The escape hatch still reaches it through either name.
      expect(
        pack({ root, defaultIgnores: false, allowSecretFiles: true }).files.map((f) => f.path),
      ).toContain("notes.txt");
    },
  );

  it("keeps a non-secret file that shares a denylisted suffix in the middle", () => {
    const root = project({
      "keys.ts": "export const keys = ['a'];\n",
      "env.ts": "export const env = 1;\n",
      "credentials.md": "# credentials\n",
      "src/a.ts": "export const a = 1;\n",
    });
    const paths = pack({ root, defaultIgnores: false, include: ["**"] }).files.map((f) => f.path);
    expect(paths.sort()).toEqual(["credentials.md", "env.ts", "keys.ts", "src/a.ts"]);
  });

  it("exposes the bypass on the CLI subcommands only", () => {
    const root = project({ ".env": SECRET, "src/a.ts": "export const a = 1;\n" });

    const blocked = capture(["secrets", root, "--json"]);
    expect(blocked.code).toBe(0);
    expect(JSON.parse(blocked.stdout).hits).toEqual([]);

    const secrets = capture(["secrets", root, "--json", "--allow-secret-files"]);
    expect(secrets.code).toBe(0);
    expect(JSON.parse(secrets.stdout).hits.map((hit: { path: string }) => hit.path)).toContain(
      ".env",
    );
    expect(secrets.errors).toContain("warning");

    const stats = capture(["stats", root, "--json", "--allow-secret-files"]);
    expect(stats.code).toBe(0);
    expect(JSON.parse(stats.stdout).files).toBe(2);

    const diff = capture(["diff", root, root, "--allow-secret-files"]);
    expect(diff.code).toBe(0);
    expect(diff.errors).toContain("warning");
  });

  it("offers --allow-secret-files on the CLI only, with a warning", () => {
    const root = project({ ".env": SECRET, "src/a.ts": "export const a = 1;\n" });
    const allowed = capture([root, "--dry-run", "--verbose", "--allow-secret-files"]);
    expect(allowed.code).toBe(0);
    expect(allowed.errors).toContain("keep    .env");
    expect(allowed.errors.toLowerCase()).toContain("warning");
    expect(allowed.errors).toContain("--allow-secret-files");

    // The action has no bypass input.
    const action = readFileSync(join(process.cwd(), "action.yml"), "utf8");
    expect(action).not.toContain("allow-secret-files");
    expect(action).not.toContain("allowSecretFiles");
  });
});
