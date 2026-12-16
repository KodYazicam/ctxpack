import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { OutputFormat } from "./pack.js";

/** Defaults a project can commit instead of repeating CLI flags. */
export interface CtxpackConfig {
  maxTokens?: number;
  format?: OutputFormat;
  out?: string;
  summary?: string;
  tree?: boolean;
  redact?: boolean;
  failOnSecrets?: boolean;
  defaultIgnores?: boolean;
  include?: string[];
  ignore?: string[];
  maxFileBytes?: number;
  /** Split the output into numbered parts of at most this many tokens. */
  splitTokens?: number;
  /** Extra ignore files, resolved relative to the config file. */
  ignoreFiles?: string[];
  /** Path-list files of exact relative paths to keep, resolved relative to the config file. */
  filesFrom?: string[];
  /** Text prepended to the pack (an instruction or note for the model). */
  header?: string;
}

export const CONFIG_FILE = "ctxpack.config.json";

/** Every key accepted in a config file; ctxpack.schema.json mirrors this. */
export const CONFIG_KEYS = [
  "$schema",
  "maxTokens",
  "format",
  "out",
  "summary",
  "tree",
  "redact",
  "failOnSecrets",
  "defaultIgnores",
  "include",
  "ignore",
  "ignoreFiles",
  "filesFrom",
  "maxFileBytes",
  "splitTokens",
  "header",
] as const;

const KEYS = new Set<string>(CONFIG_KEYS);

const FORMATS = new Set(["markdown", "xml", "json"]);

/** The explicit path when given, otherwise the default file if it exists. */
export function resolveConfigPath(root: string, explicit?: string): string | undefined {
  if (explicit) return resolve(explicit);
  const candidate = resolve(root, CONFIG_FILE);
  return existsSync(candidate) ? candidate : undefined;
}

export function loadConfig(path: string): CtxpackConfig {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read config ${path}: ${message}`);
  }
  // Tolerate a UTF-8 BOM, which JSON.parse rejects.
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid JSON in ${path}: ${message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object`);
  }

  const config: CtxpackConfig = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!KEYS.has(key)) throw new Error(`${path}: unknown option "${key}"`);
    switch (key) {
      case "$schema":
        // Editors use it to validate this file; it is not an option.
        if (typeof value !== "string" || value === "") {
          throw new Error(`${path}: $schema must be a non-empty string`);
        }
        break;
      case "maxTokens":
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          throw new Error(`${path}: maxTokens must be a positive number`);
        }
        config.maxTokens = value;
        break;
      case "maxFileBytes":
        if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
          throw new Error(`${path}: maxFileBytes must be a positive integer`);
        }
        config.maxFileBytes = value;
        break;
      case "splitTokens":
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          throw new Error(`${path}: splitTokens must be a positive number`);
        }
        config.splitTokens = value;
        break;
      case "format":
        if (typeof value !== "string" || !FORMATS.has(value)) {
          throw new Error(`${path}: format must be markdown, xml, or json`);
        }
        config.format = value as OutputFormat;
        break;
      case "out":
      case "summary":
        if (typeof value !== "string" || value === "") {
          throw new Error(`${path}: ${key} must be a non-empty string`);
        }
        config[key] = value;
        break;
      case "header":
        if (typeof value !== "string" || value.trim() === "") {
          throw new Error(`${path}: header must be a non-empty string`);
        }
        config.header = value;
        break;
      case "tree":
      case "redact":
      case "failOnSecrets":
      case "defaultIgnores":
        if (typeof value !== "boolean") {
          throw new Error(`${path}: ${key} must be true or false`);
        }
        config[key] = value;
        break;
      case "include":
      case "ignore":
      case "ignoreFiles":
      case "filesFrom":
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === "")) {
          throw new Error(`${path}: ${key} must be an array of non-empty strings`);
        }
        config[key] = value as string[];
        break;
    }
  }
  return config;
}
