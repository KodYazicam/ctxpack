import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { serveStdioMock } = vi.hoisted(() => ({ serveStdioMock: vi.fn() }));
vi.mock("@modelcontextprotocol/server/stdio", () => ({ serveStdio: serveStdioMock }));

import {
  InMemoryTransport,
  LATEST_PROTOCOL_VERSION,
  type JSONRPCResponse,
  type JSONRPCRequest,
} from "@modelcontextprotocol/server";
import {
  diffContext,
  estimateTextTokens,
  packContext,
  packContextStats,
  scanSecrets,
  statsContext,
} from "../src/mcp-tools.js";
import { createMcpServer, runMcpServer } from "../src/mcp.js";

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ctxpack-mcp-"));
  writeFileSync(join(root, "README.md"), "# fixture\n\nA small test project.\n");
  mkdirSync(join(root, "src"));
  writeFileSync(
    join(root, "src", "config.ts"),
    'export const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";\nexport const value = 42;\n',
  );
  return root;
}

interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

async function connect(): Promise<{
  request: (method: string, params?: Record<string, unknown>) => Promise<JSONRPCResponse>;
  close: () => Promise<void>;
}> {
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await clientTransport.start();

  let nextId = 1;
  const pending = new Map<string | number, (message: JSONRPCResponse) => void>();
  clientTransport.onmessage = (message) => {
    if (!("id" in message) || message.id === undefined) return;
    const resolve = pending.get(message.id);
    if (!resolve) return;
    pending.delete(message.id);
    resolve(message as JSONRPCResponse);
  };

  const send = (message: JSONRPCRequest): Promise<void> => clientTransport.send(message);
  const request = (method: string, params?: Record<string, unknown>): Promise<JSONRPCResponse> =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, resolve);
      send({ jsonrpc: "2.0", id, method, params } as JSONRPCRequest).catch(reject);
    });

  const init = await request("initialize", {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "ctxpack-test", version: "1.0.0" },
  });
  if (init.error) throw new Error(init.error.message);
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });

  return {
    request,
    close: async () => {
      await server.close();
      await clientTransport.close();
    },
  };
}

describe("mcp tools", () => {
  it("packs a repository and redacts secrets", () => {
    const root = fixture();
    const output = packContext({ root, maxTokens: 2_000 });
    const stats = packContextStats(output);

    expect(output.root).toBe(root);
    expect(stats.root).toBe(root);
    expect(stats.files).toBeGreaterThanOrEqual(2);
    expect(stats.format).toBe("markdown");
    expect(stats.secrets).toBeGreaterThan(0);
    expect(stats.redacted).toBeGreaterThan(0);
    expect(output.result.output).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(output.result.output).toContain("[REDACTED]");
  });

  it("prepends a header to a pack", () => {
    const root = fixture();
    const output = packContext({ root, header: "TASK: review this repository" });
    expect(output.result.output.startsWith("TASK: review this repository")).toBe(true);
  });

  it("scans a repository and returns only redacted snippets", () => {
    const root = fixture();
    const result = scanSecrets({ root });

    expect(result.root).toBe(root);
    expect(result.scannedFiles).toBeGreaterThanOrEqual(2);
    expect(result.count).toBeGreaterThan(0);
    expect(result.hits.some((hit) => hit.path === "src/config.ts")).toBe(true);
    expect(result.hits.every((hit) => !hit.snippet.includes("AKIAIOSFODNN7EXAMPLE"))).toBe(true);
  });

  it("scans a text string without touching the filesystem", () => {
    const result = scanSecrets({ text: 'token = "sk-proj-abcdefghijklmnopqrstuvwxyz";' });
    expect(result.root).toBeNull();
    expect(result.scannedFiles).toBe(1);
    expect(result.hits[0]?.path).toBe("<text>");
    expect(result.hits[0]?.kind).toBe("openai-key");
  });

  it("rejects text and root together at the library boundary", () => {
    expect(() => scanSecrets({ text: "x", root: "." })).toThrow(/not both/);
  });

  it("estimates text tokens", () => {
    expect(estimateTextTokens("hello world")).toBeGreaterThan(0);
    expect(estimateTextTokens("")).toBe(0);
  });

  it("defaults the root to the process cwd", () => {
    const root = fixture();
    const cwd = process.cwd();
    try {
      process.chdir(root);
      expect(packContext().root).toBe(root);
      expect(statsContext().root).toBe(root);
    } finally {
      process.chdir(cwd);
    }
  });

  it("scans the cwd when no root or text is given", () => {
    const empty = mkdtempSync(join(tmpdir(), "ctxpack-mcp-cwd-"));
    const cwd = process.cwd();
    try {
      process.chdir(empty);
      const result = scanSecrets();
      expect(result.root).toBe(empty);
      expect(result.scannedFiles).toBe(0);
    } finally {
      process.chdir(cwd);
    }
  });

  it("creates an MCP server with tools registered", () => {
    const server = createMcpServer();
    expect(typeof server.connect).toBe("function");
    expect(typeof server.close).toBe("function");
  });

  it("fails a secret scan on a missing or non-directory root", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "ctxpack-mcp-missing-")), "nope");
    expect(() => scanSecrets({ root: missing })).toThrow(/root does not exist/);
    const file = join(mkdtempSync(join(tmpdir(), "ctxpack-mcp-file-")), "a.txt");
    writeFileSync(file, "x");
    expect(() => scanSecrets({ root: file })).toThrow(/not a directory/);
  });

  it("summarizes a repository without rendering a pack", () => {
    const root = fixture();
    const stats = statsContext({ root, top: 1 });
    expect(stats.root).toBe(root);
    expect(stats.files).toBeGreaterThanOrEqual(2);
    expect(stats.byExtension.length).toBeGreaterThan(0);
    expect(stats.largest).toHaveLength(1);
    expect(stats.secrets).toBeGreaterThan(0);
  });

  it("applies or disables the built-in ignores", () => {
    const root = fixture();
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist", "generated.ts"), 'export const key = "AKIAIOSFODNN7EXAMPLE";\n');

    expect(packContext({ root, include: ["dist/**"] }).result.files).toEqual([]);
    expect(
      packContext({ root, include: ["dist/**"], defaultIgnores: false }).result.files.map(
        (file) => file.path,
      ),
    ).toEqual(["dist/generated.ts"]);

    expect(statsContext({ root, include: ["dist/**"] }).files).toBe(0);
    expect(statsContext({ root, include: ["dist/**"], defaultIgnores: false }).files).toBe(1);

    // scan_secrets is walker-based too: the same include reaches dist/ only
    // when the built-in ignores are disabled.
    expect(scanSecrets({ root, include: ["dist/**"] }).count).toBe(0);
    expect(scanSecrets({ root, include: ["dist/**"], defaultIgnores: false }).count).toBeGreaterThan(0);
  });

  it("keeps only exact paths, and an empty list keeps nothing", () => {
    const root = fixture();
    expect(packContext({ root, files: ["README.md"] }).result.files.map((file) => file.path)).toEqual([
      "README.md",
    ]);
    expect(packContext({ root, files: [] }).result.files).toEqual([]);
    expect(statsContext({ root, files: ["src/config.ts"] }).files).toBe(1);
    expect(scanSecrets({ root, files: ["README.md"] }).count).toBe(0);
    expect(scanSecrets({ root, files: ["src/config.ts"] }).count).toBeGreaterThan(0);
  });

  it("diffs two snapshots", () => {
    const before = fixture();
    const after = mkdtempSync(join(tmpdir(), "ctxpack-mcp-after-"));
    writeFileSync(join(after, "README.md"), "# fixture\n\nchanged\n");
    writeFileSync(join(after, "new.ts"), "export const added = 1;\n");

    const output = diffContext({ before, after });
    expect(output.diff.added.map((file) => file.path)).toEqual(["new.ts"]);
    expect(output.diff.removed.map((file) => file.path)).toEqual(["src/config.ts"]);
    expect(output.diff.changed.map((file) => file.path)).toEqual(["README.md"]);
    expect(output.diff.unchanged).toBe(0);
    expect(output.report).toContain("added    new.ts");
    expect(output.report).toContain("removed  src/config.ts");
  });
});

describe("mcp protocol", () => {
  it("lists, calls, and reports errors over the wire", async () => {
    const client = await connect();
    try {
      const listed = await client.request("tools/list");
      const tools = (listed.result as { tools: Array<{ name: string }> }).tools.map(
        (tool) => tool.name,
      );
      expect(tools).toEqual([
        "pack_context",
        "estimate_tokens",
        "scan_secrets",
        "diff_context",
        "stats_context",
      ]);

      const estimated = await client.request("tools/call", {
        name: "estimate_tokens",
        arguments: { text: "hello world" },
      });
      const estimate = estimated.result as ToolCallResult;
      // The exact count depends on the optional tiktoken encoder, which the
      // heuristic fallback replaces when it is not installed. Assert that the
      // tool is wired to the estimator, not a tokenizer-specific number; the
      // estimator itself is tested in mcp.test.ts and tokens.test.ts.
      const tokens = estimate.structuredContent?.tokens;
      expect(tokens).toBeGreaterThan(0);
      expect(estimate.content[0]?.text).toBe(String(tokens));

      const scanned = await client.request("tools/call", {
        name: "scan_secrets",
        arguments: { text: 'password = "hunter2hunter2"' },
      });
      const scan = scanned.result as ToolCallResult;
      expect(scan.structuredContent?.count).toBe(1);
      expect(scan.content[0]?.text).not.toContain("hunter2hunter2");
      expect(scan.content[0]?.text).toContain("[REDACTED]");

      const summarized = await client.request("tools/call", {
        name: "stats_context",
        arguments: { root: fixture(), top: 1 },
      });
      const summary = summarized.result as ToolCallResult;
      expect(summary.isError).toBeFalsy();
      expect(summary.structuredContent?.files).toBeGreaterThanOrEqual(2);
      expect(JSON.parse(summary.content[0]?.text ?? "{}").byExtension.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it("packs a repository with stats", async () => {
    const client = await connect();
    try {
      const root = fixture();
      const packed = await client.request("tools/call", {
        name: "pack_context",
        arguments: { root, maxTokens: 2_000, defaultIgnores: true, header: "TASK: wire header" },
      });
      const result = packed.result as ToolCallResult;
      expect(result.structuredContent?.files).toBeGreaterThanOrEqual(2);
      expect(result.structuredContent?.tokens).toBeGreaterThan(0);
      expect(result.structuredContent?.root).toBe(root);
      expect(result.content[0]?.text).toContain("TASK: wire header");
      expect(result.content[0]?.text).toContain("# Context pack");
      expect(result.content[0]?.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    } finally {
      await client.close();
    }
  });

  it("filters by exact paths over the wire", async () => {
    const client = await connect();
    try {
      const root = fixture();
      const packed = await client.request("tools/call", {
        name: "pack_context",
        arguments: { root, files: ["src/config.ts"], maxTokens: 2_000 },
      });
      const result = packed.result as ToolCallResult;
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.files).toBe(1);
      expect(result.content[0]?.text).toContain("src/config.ts");
      expect(result.content[0]?.text).not.toContain("README.md");
    } finally {
      await client.close();
    }
  });

  it("diffs two snapshots over the wire", async () => {
    const client = await connect();
    try {
      const before = fixture();
      const after = mkdtempSync(join(tmpdir(), "ctxpack-mcp-after-wire-"));
      writeFileSync(join(after, "README.md"), "# changed\n");

      const diffed = await client.request("tools/call", {
        name: "diff_context",
        arguments: { before, after },
      });
      const result = diffed.result as ToolCallResult;
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent?.removed as Array<{ path: string }>)[0]?.path).toBe(
        "src/config.ts",
      );
      expect(result.content[0]?.text).toContain("removed  src/config.ts");

      const bad = await client.request("tools/call", {
        name: "diff_context",
        arguments: { before: "/does/not/exist", after },
      });
      const badResult = bad.result as ToolCallResult;
      expect(badResult.isError).toBe(true);
      expect(badResult.content[0]?.text).toContain("cannot read");
    } finally {
      await client.close();
    }
  });

  it("returns an error result for a missing root and for text + root", async () => {
    const client = await connect();
    try {
      const missing = await client.request("tools/call", {
        name: "scan_secrets",
        arguments: { root: "/does/not/exist" },
      });
      const missingResult = missing.result as ToolCallResult;
      expect(missingResult.isError).toBe(true);
      expect(missingResult.content[0]?.text).toContain("root does not exist");

      const packMissing = await client.request("tools/call", {
        name: "pack_context",
        arguments: { root: "/does/not/exist" },
      });
      const packMissingResult = packMissing.result as ToolCallResult;
      expect(packMissingResult.isError).toBe(true);
      expect(packMissingResult.content[0]?.text).toContain("root does not exist");

      const both = await client.request("tools/call", {
        name: "scan_secrets",
        arguments: { text: "x", root: "." },
      });
      const bothResult = both.result as ToolCallResult;
      expect(bothResult.isError).toBe(true);
      expect(bothResult.content[0]?.text).toContain("not both");

      const badStats = await client.request("tools/call", {
        name: "stats_context",
        arguments: { root: "/does/not/exist" },
      });
      const badStatsResult = badStats.result as ToolCallResult;
      expect(badStatsResult.isError).toBe(true);
      expect(badStatsResult.content[0]?.text).toContain("root does not exist");
    } finally {
      await client.close();
    }
  });
});

describe("mcp stdio entry", () => {
  it("starts the stdio server with the server factory and logs transport errors", () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (message?: unknown) => {
      errors.push(String(message ?? ""));
    };
    try {
      runMcpServer();
      expect(serveStdioMock).toHaveBeenCalledTimes(1);
      const [factory, options] = serveStdioMock.mock.calls[0] as [
        unknown,
        { onerror: (error: Error) => void },
      ];
      expect(factory).toBe(createMcpServer);
      options.onerror(new Error("boom"));
    } finally {
      console.error = original;
    }
    expect(errors.join("\n")).toContain("ctxpack mcp: boom");
  });
});
