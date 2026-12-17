/**
 * Approximate OpenAI token counts without a native binding. If the optional
 * `tiktoken` package is installed, its encoder for gpt-4o (o200k_base) is
 * preferred, with cl100k_base as the fallback; the heuristic below is used
 * when neither is available.
 */
import { createRequire } from "node:module";

let encoder: { encode: (text: string) => { length: number } } | null | undefined;

function tiktokenEncoder(): { encode: (text: string) => { length: number } } | null {
  if (encoder !== undefined) return encoder;
  try {
    const req = createRequire(import.meta.url);
    const tiktoken = req("tiktoken") as {
      encoding_for_model?: (model: string) => { encode: (text: string) => { length: number } };
      get_encoding?: (name: string) => { encode: (text: string) => { length: number } };
    };
    encoder = tiktoken.encoding_for_model?.("gpt-4o") ?? tiktoken.get_encoding?.("cl100k_base") ?? null;
  } catch {
    encoder = null;
  }
  return encoder;
}

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/gu;
const NON_ASCII = /[^\x00-\x7F]/gu;

/**
 * Deterministic cl100k approximation. ASCII source is roughly four characters
 * per token, punctuation and indentation add a little, and non-ASCII text is
 * weighted by character class: CJK scripts cost about one token per character
 * while accented Latin, Cyrillic, Arabic, and similar scripts cost noticeably
 * more than ASCII letters of the same length.
 */
export function heuristicTokens(text: string): number {
  if (!text) return 0;
  const ascii = text.match(/[A-Za-z0-9]/g)?.length ?? 0;
  const punctuation = text.match(/[^\p{L}\p{N}\s]/gu)?.length ?? 0;
  const whitespaceRuns = text.match(/\s+/g)?.length ?? 0;
  const cjk = text.match(CJK)?.length ?? 0;
  const nonAscii = text.match(NON_ASCII)?.length ?? 0;
  const otherNonAscii = Math.max(0, nonAscii - cjk);
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const longWordExtra = words.reduce(
    (sum, word) => sum + Math.max(0, [...word].length - 8) * 0.3,
    0,
  );
  const estimate =
    ascii / 4 +
    punctuation * 0.5 +
    whitespaceRuns * 0.1 +
    otherNonAscii * 0.6 +
    cjk * 1.1 +
    longWordExtra;
  return Math.max(1, Math.round(estimate));
}

/**
 * tiktoken's BPE is quadratic on one enormous run without whitespace (a
 * minified bundle, a base64 blob, a log line): a single 200 KB line took
 * minutes. Encoding bounded chunks keeps it fast. Chunks prefer a newline in
 * their second half, so ordinary source is split where BPE rarely merges and
 * the summed count stays within a token or two of the whole-text count.
 */
const ENCODE_CHUNK = 4096;

export function splitForEncoding(text: string, size = ENCODE_CHUNK): string[] {
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error("size must be a positive integer");
  }
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      // Search only inside this chunk: lastIndexOf on the whole text rescans
      // everything before `start` when the chunk has no newline, which is
      // quadratic on one long line (a minified bundle, a base64 blob).
      const newline = text.slice(start, end).lastIndexOf("\n");
      if (newline > size / 2) end = start + newline + 1;
      // Never split a surrogate pair across two chunks. Step back when there
      // is room, otherwise forward: with a size of 1 stepping back would land
      // on the chunk start, return an empty chunk, and never advance.
      if (isSurrogatePairBoundary(text, end)) {
        end = end - 1 > start ? end - 1 : end + 1;
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/** True when `index` sits between the high and low half of a surrogate pair. */
function isSurrogatePairBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return (before & 0xfc00) === 0xd800 && (after & 0xfc00) === 0xdc00;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const enc = tiktokenEncoder();
  if (enc) {
    try {
      let total = 0;
      for (const chunk of splitForEncoding(text)) total += enc.encode(chunk).length;
      return total;
    } catch {
      return heuristicTokens(text);
    }
  }
  return heuristicTokens(text);
}

export function estimateTokensOfFiles(files: { content: string }[]): number {
  return files.reduce((sum, file) => sum + estimateTokens(file.content), 0);
}
