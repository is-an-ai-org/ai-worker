import type { Bindings } from "../env";
import type {
  ProviderAdapter,
  ProviderErrorKind,
  ProviderMessage,
  ProviderRequest,
  ProviderStreamEvent,
  ProviderTool,
} from "./types";
import { ProviderError } from "./types";

// Internal provider configuration. NEVER expose these to clients.
const NVIDIA_CHAT_COMPLETIONS_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const NVIDIA_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const DEFAULT_TIMEOUT_MS = 90_000;

interface OpenAiToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiDelta {
  content?: string | null;
  tool_calls?: OpenAiToolCallDelta[];
  /** Real model thinking tokens streamed alongside (or before) `content`. */
  reasoning_content?: string | null;
}

interface OpenAiChoice {
  delta?: OpenAiDelta;
  message?: {
    content?: string | null;
    reasoning_content?: string | null;
    tool_calls?: Array<{
      id?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
  finish_reason?: string | null;
}

interface OpenAiChunk {
  choices?: OpenAiChoice[];
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

function resolveTimeoutMs(env: Bindings): number {
  const parsed = Number.parseInt((env.PROVIDER_TIMEOUT_MS ?? "").trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

function mapHttpStatus(status: number): ProviderErrorKind {
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  if (status === 401 || status === 403) return "auth_error";
  return "bad_request";
}

function toOpenAiMessages(messages: ProviderMessage[]) {
  return messages.map((message) => {
    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: message.content.length > 0 ? message.content : null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    }
    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.toolCallId ?? "",
        content: message.content,
      };
    }
    return { role: message.role, content: message.content };
  });
}

function toOpenAiTools(tools: ProviderTool[] | undefined) {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function collectToolCall(
  pending: Map<number, PendingToolCall>,
  index: number,
  id: string | undefined,
  name: string | undefined,
  args: string | undefined,
): void {
  const existing = pending.get(index) ?? { id: `call_${index}`, name: "", arguments: "" };
  if (id) existing.id = id;
  if (name) existing.name = name;
  if (args) existing.arguments += args;
  pending.set(index, existing);
}

function* emitPendingTools(
  pending: Map<number, PendingToolCall>,
): Generator<ProviderStreamEvent> {
  const ordered = [...pending.entries()].sort(([a], [b]) => a - b);
  for (const [, tool] of ordered) {
    if (!tool.name) continue;
    yield {
      type: "tool_call",
      id: tool.id,
      name: tool.name,
      arguments: tool.arguments,
    };
  }
}

function applyChunk(
  chunk: OpenAiChunk,
  pending: Map<number, PendingToolCall>,
): { text: string | null; reasoning: string | null; finishReason: string | null } {
  const choice = chunk.choices?.[0];
  if (!choice) return { text: null, reasoning: null, finishReason: null };

  const delta = choice.delta;
  if (delta?.tool_calls) {
    for (const call of delta.tool_calls) {
      collectToolCall(
        pending,
        call.index ?? 0,
        call.id,
        call.function?.name,
        call.function?.arguments,
      );
    }
  }

  const reasoning =
    typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0
      ? delta.reasoning_content
      : null;
  const text = typeof delta?.content === "string" && delta.content.length > 0 ? delta.content : null;
  return {
    text,
    reasoning,
    finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
  };
}

async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ProviderStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const pending = new Map<number, PendingToolCall>();
  let buffer = "";
  let finishReason: string | null = null;
  let sawDone = false;

  const handleLine = (
    rawLine: string,
  ): { text: string | null; reasoning: string | null; done: boolean } => {
    const line = rawLine.trim();
    if (!line || line.startsWith(":") || !line.startsWith("data:")) {
      return { text: null, reasoning: null, done: false };
    }
    const data = line.slice(5).trim();
    if (!data) return { text: null, reasoning: null, done: false };
    if (data === "[DONE]") return { text: null, reasoning: null, done: true };

    let chunk: OpenAiChunk;
    try {
      chunk = JSON.parse(data) as OpenAiChunk;
    } catch {
      return { text: null, reasoning: null, done: false };
    }
    const result = applyChunk(chunk, pending);
    if (result.finishReason) finishReason = result.finishReason;
    return { text: result.text, reasoning: result.reasoning, done: false };
  };

  try {
    while (!sawDone) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const result = handleLine(line);
        if (result.reasoning) yield { type: "reasoning_delta", text: result.reasoning };
        if (result.text) yield { type: "text_delta", text: result.text };
        if (result.done) {
          sawDone = true;
          break;
        }
      }
    }

    buffer += decoder.decode();
    if (!sawDone && buffer.trim().length > 0) {
      const result = handleLine(buffer);
      if (result.reasoning) yield { type: "reasoning_delta", text: result.reasoning };
      if (result.text) yield { type: "text_delta", text: result.text };
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Stream already closed.
    }
    reader.releaseLock();
  }

  yield* emitPendingTools(pending);
  yield { type: "done", finishReason };
}

async function* parseJsonFallback(body: ReadableStream<Uint8Array>): AsyncGenerator<ProviderStreamEvent> {
  const text = await new Response(body).text();
  let chunk: OpenAiChunk;
  try {
    chunk = JSON.parse(text) as OpenAiChunk;
  } catch {
    throw new ProviderError("invalid_response");
  }
  const choice = chunk.choices?.[0];
  if (!choice) throw new ProviderError("invalid_response");

  const message = choice.message;
  if (typeof message?.reasoning_content === "string" && message.reasoning_content.length > 0) {
    yield { type: "reasoning_delta", text: message.reasoning_content };
  }
  if (typeof message?.content === "string" && message.content.length > 0) {
    yield { type: "text_delta", text: message.content };
  }
  const pending = new Map<number, PendingToolCall>();
  if (message?.tool_calls) {
    message.tool_calls.forEach((call, index) => {
      collectToolCall(pending, index, call.id, call.function?.name, call.function?.arguments);
    });
  }
  yield* emitPendingTools(pending);
  yield { type: "done", finishReason: choice.finish_reason ?? null };
}

/**
 * NVIDIA NIM (OpenAI-compatible) adapter.
 * Priority 10 is the first (currently only) provider.
 */
export function createNvidiaAdapter(): ProviderAdapter {
  return {
    id: "nvidia-nim",
    priority: 10,

    isConfigured(env: Bindings): boolean {
      return typeof env.NVIDIA_API_KEY === "string" && env.NVIDIA_API_KEY.trim().length > 0;
    },

    async *stream(
      request: ProviderRequest,
      env: Bindings,
      signal?: AbortSignal,
    ): AsyncGenerator<ProviderStreamEvent> {
      const apiKey = env.NVIDIA_API_KEY?.trim();
      if (!apiKey) {
        throw new ProviderError("auth_error");
      }

      const timeoutMs = resolveTimeoutMs(env);
      const controller = new AbortController();
      const externalSignal = signal ?? request.signal;
      let timedOut = false;

      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      const toProviderError = (err: unknown): ProviderError => {
        if (err instanceof ProviderError) return err;
        if (externalSignal?.aborted) return new ProviderError("aborted", undefined, { cause: err });
        if (timedOut) return new ProviderError("timeout", undefined, { cause: err });
        return new ProviderError("network_error", undefined, { cause: err });
      };

      try {
        const payload: Record<string, unknown> = {
          model: NVIDIA_MODEL,
          messages: toOpenAiMessages(request.messages),
          stream: true,
        };
        const tools = toOpenAiTools(request.tools);
        if (tools) {
          payload.tools = tools;
          payload.tool_choice = "auto";
        }
        if (typeof request.maxTokens === "number") payload.max_tokens = request.maxTokens;
        if (typeof request.temperature === "number") payload.temperature = request.temperature;

        const response = await fetch(NVIDIA_CHAT_COMPLETIONS_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!response.ok) {
          try {
            await response.body?.cancel();
          } catch {
            // Ignore body cancellation failures.
          }
          throw new ProviderError(mapHttpStatus(response.status), response.status);
        }

        if (!response.body) {
          throw new ProviderError("invalid_response");
        }

        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        const events = contentType.includes("text/event-stream")
          ? parseSseStream(response.body)
          : parseJsonFallback(response.body);

        for await (const event of events) {
          if (externalSignal?.aborted) throw new ProviderError("aborted");
          yield event;
        }
      } catch (err) {
        throw toProviderError(err);
      } finally {
        clearTimeout(timer);
        if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}
