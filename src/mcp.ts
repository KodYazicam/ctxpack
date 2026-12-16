import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { packageVersion } from "./version.js";
import {
  diffContext,
  estimateTextTokens,
  packContext,
  packContextStats,
  scanSecrets,
  statsContext,
} from "./mcp-tools.js";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const rootSchema = z
  .string()
  .optional()
  .describe("Repository directory. Defaults to the server process's current working directory.");

const maxFileBytesSchema = z
  .number()
  .int()
  .positive()
  .max(5_000_000)
  .optional()
  .describe("Truncate files larger than this many bytes. Default: 200000.");

const filesSchema = z
  .array(z.string())
  .optional()
  .describe(
    "Keep only these exact paths, relative to root (no globs). Composes with since/staged by intersection.",
  );

function errorResult(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text", text: `ctxpack: ${message}` }],
  };
}

export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "ctxpack",
    version: packageVersion(),
  });

  server.registerTool(
    "pack_context",
    {
      title: "Pack repository context",
      description:
        "Pack a local codebase into a single token-budgeted, secret-redacted context document for an LLM. " +
        "Use this when you need to hand a repository or a subset of it to another model without exceeding its context window. " +
        "Runs locally; no network access and no API key. The returned text is the rendered pack; structuredContent contains stats.",
      inputSchema: z.object({
        root: rootSchema,
        maxTokens: z
          .number()
          .int()
          .positive()
          .max(500_000)
          .optional()
          .describe("Token budget for the rendered output. Default: 80000."),
        format: z
          .enum(["markdown", "xml", "json"])
          .optional()
          .describe("Output format. Default: markdown."),
        redact: z
          .boolean()
          .optional()
          .describe("Redact secret-like strings. Default: true. Do not disable unless explicitly requested."),
        tree: z.boolean().optional().describe("Include a repository tree. Default: true."),
        include: z
          .array(z.string())
          .optional()
          .describe("Only include paths matching these globs (repeatable semantics)."),
        ignore: z
          .array(z.string())
          .optional()
          .describe("Extra gitignore-style globs to exclude."),
        maxFileBytes: maxFileBytesSchema,
        defaultIgnores: z
          .boolean()
          .optional()
          .describe(
            "Apply the built-in noise ignores (node_modules, dist, lockfiles). Default: true. Secret files (.env, keys, credentials) are always skipped.",
          ),
        since: z
          .string()
          .optional()
          .describe("Only pack files changed since this git ref (e.g. origin/main, HEAD~3)."),
        staged: z
          .boolean()
          .optional()
          .describe("Only pack staged files; combine with since to compare the index to a ref."),
        files: filesSchema,
        header: z
          .string()
          .optional()
          .describe("Text prepended to the pack, such as an instruction for the model."),
      }),
      outputSchema: z.object({
        root: z.string(),
        files: z.number().int(),
        dropped: z.number().int(),
        tokens: z.number().int(),
        redacted: z.number().int(),
        secrets: z.number().int(),
        format: z.enum(["markdown", "xml", "json"]),
      }),
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const output = packContext(input);
        return {
          content: [{ type: "text", text: output.result.output }],
          structuredContent: packContextStats(output),
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "estimate_tokens",
    {
      title: "Estimate tokens",
      description:
        "Estimate how many tokens a piece of text will consume. Uses tiktoken when installed, otherwise a deterministic heuristic. " +
        "Useful before packing a large context or deciding whether to truncate.",
      inputSchema: z.object({
        text: z.string().min(1).describe("Text to measure."),
      }),
      outputSchema: z.object({
        tokens: z.number().int(),
      }),
      annotations: READ_ONLY,
    },
    async ({ text }) => {
      try {
        const tokens = estimateTextTokens(text);
        return {
          content: [{ type: "text", text: String(tokens) }],
          structuredContent: { tokens },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "scan_secrets",
    {
      title: "Scan for secrets",
      description:
        "Scan a local repository tree or a text string for secret-like values (API keys, tokens, private keys, passwords). " +
        "Returns locations and redacted snippets; it never returns the full secret. Runs locally; no network access.",
      inputSchema: z.object({
        text: z
          .string()
          .optional()
          .describe("Scan this text instead of a directory. Cannot be combined with root."),
        root: rootSchema,
        include: z
          .array(z.string())
          .optional()
          .describe("Only scan paths matching these globs."),
        ignore: z
          .array(z.string())
          .optional()
          .describe("Extra gitignore-style globs to exclude."),
        maxFileBytes: maxFileBytesSchema,
        defaultIgnores: z
          .boolean()
          .optional()
          .describe(
            "Apply the built-in noise ignores (node_modules, dist, lockfiles). Default: true. Secret files (.env, keys, credentials) are always skipped.",
          ),
        since: z
          .string()
          .optional()
          .describe("Only scan files changed since this git ref (e.g. origin/main, HEAD~3)."),
        staged: z
          .boolean()
          .optional()
          .describe("Only scan staged files; combine with since to compare the index to a ref."),
        files: filesSchema,
        limit: z
          .number()
          .int()
          .positive()
          .max(5_000)
          .optional()
          .describe("Maximum hits to return. Default: 500."),
      }),
      outputSchema: z.object({
        root: z.string().nullable(),
        scannedFiles: z.number().int(),
        count: z.number().int(),
        truncated: z.boolean(),
        hits: z.array(
          z.object({
            path: z.string(),
            line: z.number().int(),
            kind: z.string(),
            snippet: z.string(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const output = scanSecrets(input);
        return {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
          structuredContent: output,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  const snapshotSide = z.object({
    root: z.string(),
    files: z.number().int(),
    tokens: z.number().int(),
  });
  const fileChange = z.object({
    path: z.string(),
    status: z.enum(["added", "removed", "changed"]),
    beforeTokens: z.number().int().optional(),
    afterTokens: z.number().int().optional(),
  });

  server.registerTool(
    "diff_context",
    {
      title: "Diff context snapshots",
      description:
        "Compare two context snapshots and report added, removed, and changed files plus the token delta. " +
        "Each side is a local directory (packed with the default options) or a JSON pack written by `ctxpack --format json`. " +
        "Use this after editing a repository or between two saved packs. Runs locally; no network access.",
      inputSchema: z.object({
        before: z.string().min(1).describe("Baseline directory or JSON pack."),
        after: z
          .string()
          .min(1)
          .describe("Directory or JSON pack to compare against the baseline."),
        include: z
          .array(z.string())
          .optional()
          .describe("Only compare paths matching these globs (directory sides only)."),
        ignore: z
          .array(z.string())
          .optional()
          .describe("Extra gitignore-style globs to exclude (directory sides only)."),
        maxFileBytes: maxFileBytesSchema,
        defaultIgnores: z
          .boolean()
          .optional()
          .describe(
            "Apply the built-in noise ignores (node_modules, dist, lockfiles). Default: true. Secret files (.env, keys, credentials) are always skipped.",
          ),
      }),
      outputSchema: z.object({
        before: snapshotSide,
        after: snapshotSide,
        fileDelta: z.number().int(),
        tokenDelta: z.number().int(),
        added: z.array(fileChange),
        removed: z.array(fileChange),
        changed: z.array(fileChange),
        unchanged: z.number().int(),
      }),
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const output = diffContext(input);
        return {
          content: [{ type: "text", text: output.report }],
          structuredContent: { ...output.diff },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "stats_context",
    {
      title: "Repository stats",
      description:
        "Summarize what a pack of a local repository would contain without rendering it: file count, bytes, estimated tokens, secret-like hits, a per-extension breakdown, and the largest files. " +
        "Accepts the same include/ignore/maxFileBytes options as pack_context. Use it to size a context before packing. Runs locally; no network access.",
      inputSchema: z.object({
        root: rootSchema,
        top: z
          .number()
          .int()
          .min(0)
          .max(1000)
          .optional()
          .describe("Entries in the largest-file list. Default: 10."),
        include: z
          .array(z.string())
          .optional()
          .describe("Only scan paths matching these globs (repeatable semantics)."),
        ignore: z
          .array(z.string())
          .optional()
          .describe("Extra gitignore-style globs to exclude."),
        maxFileBytes: maxFileBytesSchema,
        defaultIgnores: z
          .boolean()
          .optional()
          .describe(
            "Apply the built-in noise ignores (node_modules, dist, lockfiles). Default: true. Secret files (.env, keys, credentials) are always skipped.",
          ),
        since: z
          .string()
          .optional()
          .describe("Only scan files changed since this git ref (e.g. origin/main, HEAD~3)."),
        staged: z
          .boolean()
          .optional()
          .describe("Only scan staged files; combine with since to compare the index to a ref."),
        files: filesSchema,
      }),
      outputSchema: z.object({
        root: z.string(),
        files: z.number().int(),
        bytes: z.number().int(),
        tokens: z.number().int(),
        secrets: z.number().int(),
        byExtension: z.array(
          z.object({
            extension: z.string(),
            files: z.number().int(),
            bytes: z.number().int(),
            tokens: z.number().int(),
          }),
        ),
        largest: z.array(
          z.object({
            path: z.string(),
            bytes: z.number().int(),
            tokens: z.number().int(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const stats = statsContext(input);
        return {
          content: [{ type: "text", text: JSON.stringify(stats, null, 2) }],
          structuredContent: stats,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}

/**
 * Start the stdio MCP server. stdout is reserved for protocol messages;
 * diagnostics go to stderr.
 */
export function runMcpServer(): void {
  serveStdio(createMcpServer, {
    onerror: (error) => {
      console.error(`ctxpack mcp: ${error.message}`);
    },
  });
}
