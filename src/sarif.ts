import type { ScanSecretsOutput } from "./mcp-tools.js";

/**
 * SARIF 2.1.0 for GitHub code scanning. One rule per secret kind, one result
 * per hit. The document must never contain the matched value: only the kind
 * and the path are reported, exactly like the text report.
 */
export function formatSarif(result: ScanSecretsOutput, version: string): string {
  const kinds = [...new Set(result.hits.map((hit) => hit.kind))].sort();
  const rules = kinds.map((kind) => ({
    id: ruleId(kind),
    name: kind.replace(/-/g, " "),
    shortDescription: { text: `Possible ${kind.replace(/-/g, " ")} detected` },
    helpUri: "https://github.com/KodYazicam/ctxpack#secret-redaction",
  }));
  const results = result.hits.map((hit) => ({
    ruleId: ruleId(hit.kind),
    ruleIndex: kinds.indexOf(hit.kind),
    level: "error",
    message: { text: `Possible ${hit.kind.replace(/-/g, " ")} detected.` },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: encodePath(hit.path), uriBaseId: "%SRCROOT%" },
          region: { startLine: hit.line },
        },
      },
    ],
  }));
  return `${JSON.stringify(
    {
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "ctxpack",
              informationUri: "https://github.com/KodYazicam/ctxpack",
              version,
              rules,
            },
          },
          columnKind: "utf16CodeUnits",
          properties: { hits: result.count, truncated: result.truncated },
          results,
        },
      ],
    },
    null,
    2,
  )}\n`;
}

function ruleId(kind: string): string {
  return `ctxpack/${kind}`;
}

/** A relative path as a URI reference: spaces, `#`, and non-ASCII encoded. */
function encodePath(path: string): string {
  return path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}
