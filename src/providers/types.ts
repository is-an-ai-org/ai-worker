import type { Bindings } from "../env";

export type ProviderRole = "system" | "user" | "assistant" | "tool";

export interface ProviderToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ProviderMessage {
  role: ProviderRole;
  content: string;
  /** Assistant tool calls (for protocol history when role === "assistant"). */
  toolCalls?: ProviderToolCall[];
  /** Tool call id this result answers (when role === "tool"). */
  toolCallId?: string;
  /** Optional tool name for tool results. */
  name?: string;
}

export interface ProviderTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderRequest {
  messages: ProviderMessage[];
  tools?: ProviderTool[];
  /** Maximum tool/decision steps for the turn; the caller enforces this. */
  maxSteps?: number;
  maxTokens?: number;
  temperature?: number;
  /** Optional abort signal (e.g. client disconnected). */
  signal?: AbortSignal;
}

/** Normalized streaming events. They intentionally carry no provider/model info. */
export type ProviderStreamEvent =
  | { type: "text_delta"; text: string }
  /** Real model thinking tokens (raw; the agent sanitizes before emitting). */
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "done"; finishReason: string | null };

export interface ProviderAdapter {
  /** Internal identifier. MUST NEVER be returned to clients. */
  readonly id: string;
  /** Lower number = higher priority. */
  readonly priority: number;
  /** True when the runtime has the credentials needed to call the provider. */
  isConfigured(env: Bindings): boolean;
  /** Streams normalized events; must enforce PROVIDER_TIMEOUT_MS. */
  stream(
    request: ProviderRequest,
    env: Bindings,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderStreamEvent>;
}

export type ProviderErrorKind =
  | "timeout"
  | "rate_limited"
  | "server_error"
  | "network_error"
  | "auth_error"
  | "bad_request"
  | "aborted"
  | "invalid_response"
  | "unknown";

/** Internal error type. Messages contain no response bodies or credentials. */
export class ProviderError extends Error {
  constructor(
    public readonly kind: ProviderErrorKind,
    public readonly status?: number,
    options?: { cause?: unknown },
  ) {
    super(`provider_error:${kind}${status !== undefined ? `:${status}` : ""}`, options);
    this.name = "ProviderError";
  }

  /** Whether the router may fall back to the next provider. */
  get retryable(): boolean {
    return (
      this.kind === "timeout" ||
      this.kind === "rate_limited" ||
      this.kind === "server_error" ||
      this.kind === "network_error"
    );
  }
}

/** Client-safe error raised by the router. Carries no provider details. */
export class ProviderUnavailableError extends Error {
  constructor(
    public readonly code:
      | "no_provider_available"
      | "provider_request_failed"
      | "provider_stream_interrupted" = "no_provider_available",
  ) {
    super("Upstream provider unavailable");
    this.name = "ProviderUnavailableError";
  }
}
