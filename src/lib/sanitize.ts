/**
 * Client-facing output redaction.
 *
 * Provider/model identifiers, upstream URLs, API key shapes, and stack traces
 * must never reach the browser (SSE output, errors, persisted trace events).
 */

const KEY_PATTERN = /\bnvapi(?:-[A-Za-z0-9_-]*)?/gi;
const PROVIDER_WORD_PATTERN = /\bnvidia\b/gi;
const MODEL_WORD_PATTERN = /nemotron[\w.-]*/gi;
const URL_PATTERN = /https?:\/\/[^\s"'`<>)\]]+/gi;
const BARE_DOMAIN_PATTERN = /\b(?:[\w-]+\.)*nvidia\.com(?:\/[^\s"'`<>)\]]*)?/gi;
const STACK_LINE_PATTERN = /^[ \t]*at[ \t]+.*(?:\r?\n|$)/gm;
const INLINE_FRAME_PATTERN = /\s+at\s+(?:async\s+)?[\w.$<>[\]-]+\s*\([^)\n]*:\d+:\d+\)/g;

export const REDACTED = "[redacted]";

/** Removes provider details, model names, upstream URLs, keys, and stack traces. */
export function sanitizeClientText(input: string): string {
  if (typeof input !== "string" || input.length === 0) return "";
  let output = input;

  // Keys first so a URL or word replacement cannot leave parts of them behind.
  output = output.replace(KEY_PATTERN, REDACTED);
  output = output.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`);

  // Upstream URLs / domains (redact the whole URL, not only the host word).
  output = output.replace(URL_PATTERN, (url) => (/nvidia|nemotron/i.test(url) ? REDACTED : url));
  output = output.replace(BARE_DOMAIN_PATTERN, REDACTED);

  // Stack trace frames.
  output = output.replace(STACK_LINE_PATTERN, "");
  output = output.replace(INLINE_FRAME_PATTERN, "");

  // Provider and model identifiers.
  output = output.replace(MODEL_WORD_PATTERN, REDACTED);
  output = output.replace(PROVIDER_WORD_PATTERN, REDACTED);

  return output;
}

/** Recursively sanitizes strings in an SSE payload before emission/persistence. */
export function sanitizeSsePayload<T>(value: T): T {
  if (typeof value === "string") return sanitizeClientText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeSsePayload(item)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = sanitizeSsePayload(item);
    }
    return result as T;
  }
  return value;
}

const STREAM_HOLD_CHARS = 96;
const TOKEN_DELIMITERS = /[\s"'`<>()[\]{}]/;
const SENSITIVE_PREFIXES = [
  "nvidia",
  "nvidia.com",
  "api.nvidia.com",
  "integrate.api.nvidia.com",
  "nemotron",
  "nvapi-",
  "nvapi",
  "http://",
  "https://",
  "www.",
];

function activeTokenStart(buffer: string, cut: number): number {
  let start = cut;
  while (start > 0 && !TOKEN_DELIMITERS.test(buffer[start - 1])) start--;
  return start;
}

function isUnsafeCut(buffer: string, cut: number): number {
  // Keep an entire stack-frame line together so it can be removed cleanly.
  const lastNewline = buffer.lastIndexOf("\n", cut - 1);
  const lineStart = lastNewline + 1;
  const nextNewline = buffer.indexOf("\n", cut);
  const lineEnd = nextNewline === -1 ? buffer.length : nextNewline;
  if (/^[ \t]*at[ \t]+/.test(buffer.slice(lineStart, lineEnd))) {
    return lineStart;
  }

  // Never split a URL/domain/key/word that might be (or become) sensitive.
  const tokenStart = activeTokenStart(buffer, cut);
  const tokenPrefix = buffer.slice(tokenStart, cut).toLowerCase();
  if (tokenPrefix.length > 0) {
    const sensitive =
      tokenPrefix.includes("nvidia") ||
      tokenPrefix.includes("nemotron") ||
      tokenPrefix.includes("nvapi") ||
      tokenPrefix.includes("://") ||
      SENSITIVE_PREFIXES.some((prefix) => prefix.startsWith(tokenPrefix));
    if (sensitive) return tokenStart;
  }
  return cut;
}

export interface StreamSanitizer {
  /** Sanitized, safe-to-emit text for this chunk (may be empty while buffering). */
  push(chunk: string): string;
  /** Emits any buffered tail. Call once at the end of a model turn. */
  flush(): string;
}

/**
 * Stateful sanitizer that survives secret/name patterns split across streaming
 * chunks. It holds back a small tail until it can prove the prefix is safe.
 */
export function createStreamSanitizer(): StreamSanitizer {
  let buffer = "";

  return {
    push(chunk: string): string {
      if (typeof chunk !== "string" || chunk.length === 0) return "";
      buffer += chunk;

      let cut = buffer.length - STREAM_HOLD_CHARS;
      if (cut <= 0) return "";
      cut = isUnsafeCut(buffer, cut);
      if (cut <= 0) return "";

      const safeRaw = buffer.slice(0, cut);
      buffer = buffer.slice(cut);
      return sanitizeClientText(safeRaw);
    },

    flush(): string {
      if (buffer.length === 0) return "";
      const remaining = buffer;
      buffer = "";
      return sanitizeClientText(remaining);
    },
  };
}
