import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../src/env";
import { createNvidiaAdapter } from "../src/providers/nvidia";
import type { ProviderStreamEvent } from "../src/providers/types";

function sseBody(chunks: unknown[]): string {
  return [
    ": keep-alive",
    ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`),
    "data: [DONE]",
    "",
  ].join("\n\n");
}

function sseResponse(body: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function collect(
  adapter: ReturnType<typeof createNvidiaAdapter>,
  env: Bindings,
): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const event of adapter.stream(
    { messages: [{ role: "user", content: "hi" }] },
    env,
  )) {
    events.push(event);
  }
  return events;
}

describe("nvidia provider adapter", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("emits reasoning_delta from delta.reasoning_content alongside text_delta", async () => {
    const body = sseBody([
      { choices: [{ delta: { reasoning_content: "Think about " } }] },
      { choices: [{ delta: { reasoning_content: "the layout." } }] },
      { choices: [{ delta: { content: "Here is the plan." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponse(body)),
    );

    const events = await collect(createNvidiaAdapter(), {
      NVIDIA_API_KEY: "test-key",
    } as Bindings);

    expect(events).toEqual([
      { type: "reasoning_delta", text: "Think about " },
      { type: "reasoning_delta", text: "the layout." },
      { type: "text_delta", text: "Here is the plan." },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("supports reasoning_content in non-streaming JSON responses", async () => {
    const body = JSON.stringify({
      choices: [
        {
          message: {
            reasoning_content: "Non-stream thinking.",
            content: "Non-stream answer.",
          },
          finish_reason: "stop",
        },
      ],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(body, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );

    const events = await collect(createNvidiaAdapter(), {
      NVIDIA_API_KEY: "test-key",
    } as Bindings);

    expect(events).toEqual([
      { type: "reasoning_delta", text: "Non-stream thinking." },
      { type: "text_delta", text: "Non-stream answer." },
      { type: "done", finishReason: "stop" },
    ]);
  });
});
