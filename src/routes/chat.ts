import { desc, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { aiMessages, aiProjects } from "../../drizzle/schema";
import type { AppType } from "../env";
import { getConfig } from "../lib/config";
import { AppError, sanitizeErrorForClient } from "../lib/errors";
import { acquireStreamLock } from "../lib/lock";
import { requireSubdomainParam } from "../lib/params";
import { parseProjectFiles, requireOwnedProject } from "../lib/projects";
import { sanitizeSsePayload } from "../lib/prompt";
import { enforceMessageQuota } from "../lib/quota";
import { authMiddleware } from "../middleware/auth";
import { ProviderUnavailableError } from "../providers/types";
import {
  runAgent,
  type AgentHistoryMessage,
  type PersistedAgentEvent,
} from "../tools/agent";

type SseSend = (event: string, payload: unknown) => Promise<void>;

function createSseResponse(run: (send: SseSend, signal: AbortSignal) => Promise<void>): Response {
  const encoder = new TextEncoder();
  const abortController = new AbortController();
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send: SseSend = async (event, payload) => {
        if (closed) return;
        const safePayload = sanitizeSsePayload(payload);
        const frame = `event: ${event}\ndata: ${JSON.stringify(safePayload)}\n\n`;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          closed = true;
          abortController.abort();
        }
      };

      void (async () => {
        try {
          await run(send, abortController.signal);
        } catch (err) {
          if (!closed) {
            const safe = sanitizeErrorForClient(err);
            await send("error", {
              code: safe.status < 500 ? safe.code : "internal_error",
              message: safe.status < 500 ? safe.message : "Internal server error",
            });
          }
        } finally {
          if (!closed) {
            closed = true;
            try {
              controller.close();
            } catch {
              // Stream already closed/cancelled.
            }
          }
        }
      })();
    },
    cancel() {
      closed = true;
      abortController.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

function mapAgentError(err: unknown): { code: string; message: string } {
  if (err instanceof ProviderUnavailableError) {
    switch (err.code) {
      case "no_provider_available":
        return {
          code: "assistant_unavailable",
          message: "The assistant is temporarily unavailable. Please try again later.",
        };
      case "provider_stream_interrupted":
        return {
          code: "stream_interrupted",
          message: "The response was interrupted. Please try again.",
        };
      default:
        return {
          code: "assistant_unavailable",
          message: "The assistant could not complete the request. Please try again.",
        };
    }
  }
  const safe = sanitizeErrorForClient(err);
  if (err instanceof AppError && safe.status < 500) {
    return { code: safe.code, message: safe.message };
  }
  return { code: "internal_error", message: "Internal server error" };
}

function parsePrompt(body: unknown, maxChars: number): string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AppError(400, "invalid_prompt", "Prompt is required");
  }
  const raw = (body as { prompt?: unknown }).prompt;
  if (typeof raw !== "string") {
    throw new AppError(400, "invalid_prompt", "Prompt is required");
  }
  if ([...raw].length > maxChars) {
    throw new AppError(
      400,
      "prompt_too_long",
      `Prompt must be at most ${maxChars} characters`,
    );
  }
  const prompt = raw.trim();
  if (prompt.length === 0) {
    throw new AppError(400, "invalid_prompt", "Prompt is required");
  }
  return prompt;
}

export function registerChatRoute(app: Hono<AppType>): void {
  /**
   * SSE chat turn:
   * - strict Origin (global middleware) + auth + project ownership
   * - validates prompt length (MAX_PROMPT_CHARS)
   * - acquires per-user KV stream lock (429 if already streaming, deleted in finally)
   * - atomically reserves daily user/global quota before calling the provider
   * - saves a snapshot of draft_files_json on the new user message for Undo
   * - streams quota/snapshot/trace/diff/text/error/done events
   * - persists draft files and assistant message + trace/diff events at the end
   */
  app.post("/projects/:subdomain/chat", authMiddleware, async (c) => {
    const user = c.get("user");
    const db = c.get("db");
    const config = getConfig(c.env);
    const subdomain = requireSubdomainParam(c.req.param("subdomain"));

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new AppError(400, "invalid_request", "Invalid request body");
    }
    const prompt = parsePrompt(body, config.maxPromptChars);

    const project = await requireOwnedProject(db, subdomain, user.userId);

    const releaseLock = await acquireStreamLock(c.env, user.userId);
    let handedOff = false;

    try {
      // Atomically reserve one message from both daily limits before the provider call.
      const quota = await enforceMessageQuota(db, c.env, user.userId);

      const lastRow = await db
        .select({ seq: aiMessages.seq })
        .from(aiMessages)
        .where(eq(aiMessages.projectId, project.id))
        .orderBy(desc(aiMessages.seq))
        .limit(1)
        .get();
      const userSeq = (lastRow?.seq ?? 0) + 1;
      const userMessageId = crypto.randomUUID();
      const now = Date.now();

      // Snapshot is the draft map from BEFORE this turn, used by POST .../undo.
      const snapshotJson = project.draftFilesJson;
      await db.insert(aiMessages).values({
        id: userMessageId,
        projectId: project.id,
        seq: userSeq,
        role: "user",
        content: prompt,
        eventsJson: null,
        snapshotJson,
        createdAt: now,
      });

      const contextLimit = Math.max(0, config.maxContextMessages);
      let history: AgentHistoryMessage[] = [];
      if (contextLimit > 0) {
        const historyRows = await db
          .select()
          .from(aiMessages)
          .where(eq(aiMessages.projectId, project.id))
          .orderBy(desc(aiMessages.seq))
          .limit(contextLimit);
        history = historyRows
          .reverse()
          .map((row) => ({
            role: row.role === "user" ? ("user" as const) : ("assistant" as const),
            content: row.content,
          }));
      }

      const initialFiles = parseProjectFiles(project.draftFilesJson);

      const response = createSseResponse(async (send, signal) => {
        try {
          await send("quota", quota);
          await send("snapshot", { messageId: userMessageId, seq: userSeq });

          const result = await runAgent({
            env: c.env,
            files: initialFiles,
            history,
            maxToolSteps: config.maxToolSteps,
            maxContextMessages: contextLimit,
            emit: send,
            signal,
          });

          const assistantId = crypto.randomUUID();
          const assistantSeq = userSeq + 1;
          const finishedAt = Date.now();
          const persistedEvents: PersistedAgentEvent[] = result.events;

          await db
            .update(aiProjects)
            .set({
              draftFilesJson: JSON.stringify(result.files),
              updatedAt: finishedAt,
            })
            .where(eq(aiProjects.id, project.id));

          await db.insert(aiMessages).values({
            id: assistantId,
            projectId: project.id,
            seq: assistantSeq,
            role: "assistant",
            content: result.assistantText,
            eventsJson: JSON.stringify(persistedEvents),
            snapshotJson: null,
            createdAt: finishedAt,
          });

          if (!signal.aborted) {
            await send("done", { messageId: assistantId });
          }
        } catch (err) {
          if (!signal.aborted) {
            const safe = mapAgentError(err);
            await send("error", { code: safe.code, message: safe.message });
          }
        } finally {
          await releaseLock();
        }
      });

      handedOff = true;
      return response;
    } finally {
      if (!handedOff) {
        await releaseLock();
      }
    }
  });
}
