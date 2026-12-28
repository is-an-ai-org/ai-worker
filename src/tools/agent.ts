import type { Bindings } from "../env";
import type { DiffHunk } from "../lib/diff";
import {
  SYSTEM_PROMPT,
  buildProjectContextMessage,
  createStreamSanitizer,
  sanitizeSsePayload,
  wrapToolResult,
  wrapUserRequest,
} from "../lib/prompt";
import { providerRouter } from "../providers";
import type {
  ProviderMessage,
  ProviderRequest,
  ProviderStreamEvent,
  ProviderToolCall,
} from "../providers/types";
import type { ProjectFiles } from "../types";
import { AGENT_TOOLS, createToolContext, executeTool } from "./index";

export interface AgentHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AgentTracePayload {
  id: string;
  title: string;
  status: "running" | "ok" | "error";
  detail?: string;
  /** Tool name (e.g. "edit_file"), used only to choose a semantic UI icon. */
  tool?: string;
}

export interface AgentDiffPayload {
  id: string;
  path: string;
  added: number;
  removed: number;
  hunks: DiffHunk[];
}

/**
 * Real streamed model thinking. `reasoning_start` marks the beginning,
 * `reasoning_delta` streams sanitized chunks live (not persisted), and
 * `reasoning_end` carries the final duration + full sanitized text so refreshes
 * can replay "Thought for Ns".
 */
export interface AgentReasoningPayload {
  id: string;
  durationMs?: number;
  text?: string;
}

export type PersistedAgentEvent =
  | ({ type: "trace_start" | "trace_delta" | "trace_end" } & AgentTracePayload)
  | ({ type: "diff_start" | "diff_delta" | "diff_end" } & AgentDiffPayload)
  | ({ type: "reasoning_start" | "reasoning_end" } & AgentReasoningPayload);

export interface AgentRouterLike {
  stream(
    request: ProviderRequest,
    env: Bindings,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderStreamEvent>;
}

export interface RunAgentOptions {
  env: Bindings;
  files: ProjectFiles;
  /** Recent linear-chat messages, oldest first, including the current user message. */
  history: AgentHistoryMessage[];
  maxToolSteps: number;
  maxContextMessages: number;
  emit: (event: string, payload: unknown) => Promise<void> | void;
  signal?: AbortSignal;
  /** Injectable for tests; defaults to the priority-ordered provider router. */
  router?: AgentRouterLike;
}

export interface AgentResult {
  files: ProjectFiles;
  assistantText: string;
  events: PersistedAgentEvent[];
}

function previewToolTitle(name: string, rawArgs: unknown): string {
  let parsed: unknown = rawArgs;
  if (typeof parsed === "string") {
    try {
      parsed = parsed.trim().length === 0 ? {} : JSON.parse(parsed);
    } catch {
      parsed = {};
    }
  }
  const maybePath =
    parsed !== null && typeof parsed === "object"
      ? (parsed as { path?: unknown }).path
      : undefined;
  const path = typeof maybePath === "string" ? maybePath.slice(0, 120) : undefined;
  switch (name) {
    case "list_files":
      return "List files";
    case "read_file":
      return path ? `Read ${path}` : "Read file";
    case "create_file":
      return path ? `Create ${path}` : "Create file";
    case "edit_file":
      return path ? `Edit ${path}` : "Edit file";
    case "delete_file":
      return path ? `Delete ${path}` : "Delete file";
    default:
      return "Run tool";
  }
}

/**
 * Runs one streaming agent turn:
 * - system prompt + compact file tree + last MAX_CONTEXT_MESSAGES messages
 * - up to MAX_TOOL_STEPS structured tools against an in-memory draft map
 * - streams real sanitized reasoning (reasoning_start / reasoning_delta /
 *   reasoning_end) and emits sanitized tool trace/diff/text SSE events
 * - returns replay events (reasoning_end keeps the full thinking text)
 *
 * No synthetic/filler trace rows are emitted: every trace row corresponds to a
 * real tool call (or the index.html restore guard).
 *
 * The caller persists the returned files/messages at the end of the turn.
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentResult> {
  const router = options.router ?? providerRouter;
  const maxToolSteps = Math.max(0, Math.floor(options.maxToolSteps));
  const maxContextMessages = Math.max(0, Math.floor(options.maxContextMessages));
  const ctx = createToolContext(options.files);
  const events: PersistedAgentEvent[] = [];
  const streamSanitizer = createStreamSanitizer();
  let assistantText = "";

  const emit = options.emit;

  const record = async (type: string, payload: Record<string, unknown>): Promise<void> => {
    const safe = sanitizeSsePayload(payload);
    events.push({ type, ...safe } as PersistedAgentEvent);
    await emit(type, safe);
  };

  const emitText = async (text: string): Promise<void> => {
    if (text.length === 0) return;
    assistantText += text;
    await emit("text_delta", { text });
  };

  const chatHistory =
    maxContextMessages === 0 ? [] : options.history.slice(-maxContextMessages);

  const providerMessages: ProviderMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "system", content: buildProjectContextMessage(ctx.files) },
    ...chatHistory.map(
      (message): ProviderMessage =>
        message.role === "user"
          ? { role: "user", content: wrapUserRequest(message.content) }
          : { role: "assistant", content: message.content },
    ),
  ];

  const maxRounds = maxToolSteps + 1;
  let totalToolCalls = 0;

  for (let round = 0; round < maxRounds; round++) {
    // Refresh the compact tree each round so the model sees prior edits.
    providerMessages[1] = { role: "system", content: buildProjectContextMessage(ctx.files) };

    const canUseTools = round < maxToolSteps && totalToolCalls < maxToolSteps;
    const calls: ProviderToolCall[] = [];
    let roundText = "";

    // Real model thinking for this round, redacted through its own streaming
    // sanitizer so provider names, URLs and API keys never reach the client.
    const reasoningId = `reasoning-${round}`;
    const reasoningSanitizer = createStreamSanitizer();
    let reasoningStarted = false;
    let reasoningOpen = false;
    let reasoningStartedAt = 0;
    let reasoningText = "";

    const finishReasoning = async (): Promise<void> => {
      if (!reasoningOpen) return;
      reasoningOpen = false;
      const reasoningTail = reasoningSanitizer.flush();
      if (reasoningTail.length > 0) {
        reasoningText += reasoningTail;
        await emit("reasoning_delta", { id: reasoningId, text: reasoningTail });
      }
      const durationMs = Math.max(0, Date.now() - reasoningStartedAt);
      await record("reasoning_end", {
        id: reasoningId,
        durationMs,
        text: reasoningText,
      });
    };

    try {
      for await (const event of router.stream(
        {
          messages: providerMessages.slice(),
          tools: canUseTools ? AGENT_TOOLS : undefined,
          maxSteps: maxToolSteps,
        },
        options.env,
        options.signal,
      )) {
        if (event.type === "reasoning_delta") {
          if (event.text.length === 0) continue;
          if (!reasoningStarted) {
            reasoningStarted = true;
            reasoningOpen = true;
            reasoningStartedAt = Date.now();
            await record("reasoning_start", { id: reasoningId });
          }
          const safeReasoning = reasoningSanitizer.push(event.text);
          if (safeReasoning.length > 0) {
            reasoningText += safeReasoning;
            await emit("reasoning_delta", { id: reasoningId, text: safeReasoning });
          }
        } else if (event.type === "text_delta") {
          const safeText = streamSanitizer.push(event.text);
          if (safeText.length > 0) {
            roundText += safeText;
            await emitText(safeText);
          }
        } else if (event.type === "tool_call") {
          calls.push({
            id: event.id,
            name: event.name,
            arguments: event.arguments,
          });
        }
      }
    } catch (err) {
      const tail = streamSanitizer.flush();
      if (tail.length > 0) await emitText(tail);
      await finishReasoning();
      throw err;
    }

    const tail = streamSanitizer.flush();
    if (tail.length > 0) {
      roundText += tail;
      await emitText(tail);
    }
    await finishReasoning();

    if (calls.length === 0) break;

    const normalizedCalls: ProviderToolCall[] = calls.map((call, index) => ({
      id: `call_${round}_${index}`,
      name: call.name,
      arguments: call.arguments,
    }));

    providerMessages.push({
      role: "assistant",
      content: roundText,
      toolCalls: normalizedCalls,
    });

    for (const call of normalizedCalls) {
      if (totalToolCalls >= maxToolSteps) {
        const title = previewToolTitle(call.name, call.arguments);
        const detail = `Tool step limit reached (max ${maxToolSteps}). No more tools can run; summarize the work for the user.`;
        await record("trace_start", {
          id: call.id,
          title,
          status: "running",
          tool: call.name,
        });
        await record("trace_end", {
          id: call.id,
          title,
          status: "error",
          detail,
          tool: call.name,
        });
        providerMessages.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: wrapToolResult(
            call.name,
            JSON.stringify({ ok: false, error: detail }),
          ),
        });
        continue;
      }

      totalToolCalls++;
      const result = executeTool(ctx, call.name, call.arguments);
      const title = result.title;

      await record("trace_start", {
        id: call.id,
        title,
        status: "running",
        tool: call.name,
      });

      if (result.ok && result.diff) {
        const diff = result.diff;
        const diffId = `diff-${call.id}`;
        const totals = {
          id: diffId,
          path: diff.path,
          added: diff.added,
          removed: diff.removed,
        };
        await record("diff_start", { ...totals, added: 0, removed: 0, hunks: [] });
        if (diff.hunks.length === 0) {
          await record("diff_delta", { ...totals, hunks: [] });
        } else {
          for (const hunk of diff.hunks) {
            await record("diff_delta", { ...totals, hunks: [hunk] });
          }
        }
        await record("diff_end", { ...totals, hunks: diff.hunks });
      }

      await record("trace_end", {
        id: call.id,
        title,
        status: result.ok ? "ok" : "error",
        detail: result.ok ? (result.detail ?? "Done") : (result.error ?? "Operation failed"),
        tool: call.name,
      });

      providerMessages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: wrapToolResult(call.name, result.result),
      });
    }
  }

  // index.html must never be left missing at the end of a turn.
  if (ctx.originalIndexHtml && !ctx.files["index.html"]) {
    ctx.files["index.html"] = { ...ctx.originalIndexHtml };
    const id = "protect-index-html";
    const title = "Protect index.html";
    const detail = "index.html was restored because it must exist at the end of the turn.";
    await record("trace_start", { id, title, status: "running" });
    await record("trace_end", { id, title, status: "error", detail });
  }

  return {
    files: ctx.files,
    assistantText,
    events,
  };
}
