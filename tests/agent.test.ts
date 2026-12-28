import { describe, expect, it } from "vitest";
import { runAgent } from "../src/tools/agent";
import type { Bindings } from "../src/env";
import type { ProviderRequest, ProviderStreamEvent } from "../src/providers/types";
import { createTextProjectFile } from "../src/lib/files";
import type { ProjectFiles } from "../src/types";

interface FakeRouter {
  requests: ProviderRequest[];
  stream: (
    request: ProviderRequest,
    env: Bindings,
    signal?: AbortSignal,
  ) => AsyncGenerator<ProviderStreamEvent>;
}

function makeFakeRouter(responses: ProviderStreamEvent[][]): FakeRouter {
  const queue = responses.map((items) => [...items]);
  const requests: ProviderRequest[] = [];
  return {
    requests,
    async *stream(request: ProviderRequest) {
      requests.push(request);
      const events = queue.shift() ?? [{ type: "done", finishReason: "stop" }];
      for (const event of events) yield event;
    },
  };
}

function makeFiles(): ProjectFiles {
  return {
    "index.html": createTextProjectFile("index.html", "<h1>Old</h1>\n<p>Body</p>"),
  };
}

describe("runAgent", () => {
  it("streams text, sanitized reasoning and tool diffs, executes partial edits, and records replay events", async () => {
    const router = makeFakeRouter([
      [
        { type: "reasoning_delta", text: "Considering NVIDIA ne" },
        { type: "reasoning_delta", text: "motron layout for the heading. " },
        { type: "reasoning_delta", text: "Need to edit index.html." },
        { type: "text_delta", text: "Working with NVIDIA on index.html. " },
        {
          type: "tool_call",
          id: "call_1",
          name: "edit_file",
          arguments: JSON.stringify({
            path: "index.html",
            search: "<h1>Old</h1>",
            replace: "<h1>New</h1>",
          }),
        },
        { type: "done", finishReason: "tool_calls" },
      ],
      [
        { type: "text_delta", text: "Done." },
        { type: "done", finishReason: "stop" },
      ],
    ]);

    const emitted: Array<{ event: string; payload: any }> = [];
    const result = await runAgent({
      env: {} as Bindings,
      files: makeFiles(),
      history: [
        { role: "assistant", content: "old assistant" },
        { role: "assistant", content: "old assistant 2" },
        { role: "user", content: "Change the heading" },
      ],
      maxToolSteps: 6,
      maxContextMessages: 2,
      router,
      emit: async (event, payload) => {
        emitted.push({ event, payload });
      },
    });

    expect(result.files["index.html"].content).toBe("<h1>New</h1>\n<p>Body</p>");
    expect(result.assistantText).toContain("Working with [redacted] on index.html.");
    expect(result.assistantText).toContain("Done.");

    const eventNames = emitted.map((item) => item.event);
    expect(eventNames).toContain("reasoning_start");
    expect(eventNames).toContain("reasoning_delta");
    expect(eventNames).toContain("reasoning_end");
    expect(eventNames).toContain("trace_start");
    expect(eventNames).toContain("trace_end");
    expect(eventNames).toContain("diff_start");
    expect(eventNames).toContain("diff_delta");
    expect(eventNames).toContain("diff_end");
    expect(eventNames).toContain("text_delta");

    // Real reasoning is streamed once, sanitized, with the full text in the end event.
    const reasoningStarts = emitted.filter((item) => item.event === "reasoning_start");
    expect(reasoningStarts).toHaveLength(1);
    expect(reasoningStarts[0].payload).toMatchObject({ id: "reasoning-0" });
    const reasoningEnd = emitted.find((item) => item.event === "reasoning_end");
    expect(reasoningEnd?.payload).toMatchObject({ id: "reasoning-0" });
    expect(typeof reasoningEnd?.payload.durationMs).toBe("number");
    expect(reasoningEnd?.payload.durationMs).toBeGreaterThanOrEqual(0);
    expect(reasoningEnd?.payload.text).toBe(
      "Considering [redacted] [redacted] layout for the heading. Need to edit index.html.",
    );
    const streamedReasoning = emitted
      .filter((item) => item.event === "reasoning_delta")
      .map((item) => item.payload.text)
      .join("");
    expect(streamedReasoning).toBe(reasoningEnd?.payload.text);

    // Persisted replay events keep the reasoning (start + end with duration/text).
    expect(result.events).toContainEqual({
      type: "reasoning_start",
      id: "reasoning-0",
    });
    expect(result.events).toContainEqual({
      type: "reasoning_end",
      id: "reasoning-0",
      durationMs: reasoningEnd?.payload.durationMs,
      text: reasoningEnd?.payload.text,
    });

    // No fake/synthetic planning or review trace rows.
    expect(JSON.stringify(emitted)).not.toMatch(
      /Planning the changes|Reviewing the result|Thinking about the request|Response ready/,
    );
    expect(eventNames).not.toContain("trace_delta");

    // Tool traces are real and carry the tool name used for semantic icons.
    const toolEnd = result.events.find(
      (e) => e.type === "trace_end" && (e as { tool?: string }).tool === "edit_file",
    ) as { title: string; status: string; detail?: string } | undefined;
    expect(toolEnd).toBeDefined();
    expect(toolEnd?.title).toBe("Edit index.html");
    expect(toolEnd?.status).toBe("ok");

    const diffEnd = emitted.find((item) => item.event === "diff_end");
    expect(diffEnd?.payload).toMatchObject({ path: "index.html", added: 1, removed: 1 });
    expect(diffEnd?.payload.hunks[0].lines).toEqual([
      { type: "del", lineNo: 1, text: "<h1>Old</h1>" },
      { type: "add", lineNo: 1, text: "<h1>New</h1>" },
      { type: "ctx", lineNo: 2, text: "<p>Body</p>" },
    ]);

    // No provider/model/secret leakage in any emitted or persisted event.
    expect(JSON.stringify(emitted)).not.toMatch(/nvidia|nemotron|nvapi/i);
    expect(JSON.stringify(result.events)).not.toMatch(/nvidia|nemotron|nvapi/i);
    expect(result.events.some((e) => e.type === "diff_end")).toBe(true);

    // Context: exactly 2 system messages + last 2 chat messages (maxContextMessages).
    const firstRequest = router.requests[0];
    expect(firstRequest.messages[0].role).toBe("system");
    expect(firstRequest.messages[1].role).toBe("system");
    expect(firstRequest.messages[1].content).toContain("<project_files>");
    expect(firstRequest.messages[1].content).not.toContain("<h1>Old</h1>");
    const chatMessages = firstRequest.messages.filter(
      (m) => m.role === "user" || m.role === "assistant",
    );
    expect(chatMessages).toHaveLength(2);
    expect(chatMessages[0].content).toBe("old assistant 2");
    expect(chatMessages[1].content).toContain("<user_request>");

    // Second provider call receives the tool result.
    const secondRequest = router.requests[1];
    expect(secondRequest.messages.some((m) => m.role === "tool")).toBe(true);
  });

  it("never executes more than maxToolSteps tools even if the model keeps calling them", async () => {
    const toolCall: ProviderStreamEvent = {
      type: "tool_call",
      id: "call_loop",
      name: "create_file",
      arguments: JSON.stringify({ path: "note.txt", content: "note" }),
    };
    const router = makeFakeRouter([
      [toolCall],
      [toolCall],
      [toolCall],
    ]);

    const emitted: Array<{ event: string; payload: any }> = [];
    const result = await runAgent({
      env: {} as Bindings,
      files: makeFiles(),
      history: [{ role: "user", content: "loop" }],
      maxToolSteps: 1,
      maxContextMessages: 20,
      router,
      emit: async (event, payload) => {
        emitted.push({ event, payload });
      },
    });

    expect(router.requests).toHaveLength(2);
    expect(result.files["note.txt"]).toBeDefined();
    // The second provider call is not given tools, and any stray tool call is rejected.
    expect(router.requests[1].tools).toBeUndefined();
    const toolErrors = emitted.filter(
      (item) =>
        item.event === "trace_end" && item.payload.status === "error" && /limit/i.test(item.payload.detail ?? ""),
    );
    expect(toolErrors.length).toBeGreaterThanOrEqual(1);
  });

  it("redacts provider names, URLs and API keys split across streamed reasoning chunks", async () => {
    const router = makeFakeRouter([
      [
        {
          type: "reasoning_delta",
          text: "I will inspect the page structure carefully first. ",
        },
        {
          type: "reasoning_delta",
          text: "The key nvapi-secret123456789 must never leak. ",
        },
        {
          type: "reasoning_delta",
          text: "Also avoid https://integrate.api.nvidia.com/v1 and any nemotron mention.",
        },
        { type: "text_delta", text: "All set." },
        { type: "done", finishReason: "stop" },
      ],
    ]);

    const emitted: Array<{ event: string; payload: any }> = [];
    const result = await runAgent({
      env: {} as Bindings,
      files: makeFiles(),
      history: [{ role: "user", content: "say hi" }],
      maxToolSteps: 6,
      maxContextMessages: 20,
      router,
      emit: async (event, payload) => {
        emitted.push({ event, payload });
      },
    });

    const serialized = JSON.stringify({ emitted, events: result.events });
    expect(serialized).not.toMatch(/nvapi|nvidia|nemotron|integrate\.api/i);
    expect(serialized).toContain("[redacted]");

    const reasoningEnd = result.events.find((e) => e.type === "reasoning_end") as
      | { text?: string; durationMs?: number }
      | undefined;
    expect(reasoningEnd?.text).toContain("I will inspect the page structure");
    expect(typeof reasoningEnd?.durationMs).toBe("number");

    // A plain text response produces no fabricated trace rows at all.
    expect(result.events.some((e) => e.type.startsWith("trace_"))).toBe(false);
  });
});
