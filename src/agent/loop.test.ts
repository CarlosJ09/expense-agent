import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createFakeLlm } from "../llm/fakeClient.ts";
import { createRegistry, defineTool } from "../tools/registry.ts";
import { type AgentOptions, runAgent } from "./loop.ts";

const echoTool = defineTool({
  name: "echo",
  description: "Echoes the text back.",
  inputSchema: z.object({ text: z.string() }),
  risk: "read",
  async handler({ text }) {
    return { echoed: text };
  },
});

const failingTool = defineTool({
  name: "explode",
  description: "Always fails.",
  inputSchema: z.object({}),
  risk: "read",
  async handler() {
    throw new Error("boom");
  },
});

function options(llm: AgentOptions["llm"], overrides: Partial<AgentOptions> = {}): AgentOptions {
  return {
    llm,
    tools: createRegistry([echoTool, failingTool]),
    systemPrompt: "test prompt",
    maxSteps: 5,
    prices: { inputPer1M: 1, outputPer1M: 2 },
    ...overrides,
  };
}

/** The content of the tool message the model received on its last call. */
function lastToolResult(llm: ReturnType<typeof createFakeLlm>): unknown {
  const lastCall = llm.calls.at(-1) ?? [];
  const toolMessage = lastCall.findLast((m) => m.role === "tool");
  return JSON.parse(String(toolMessage?.content));
}

describe("runAgent", () => {
  it("returns the answer directly when the model calls no tools", async () => {
    const llm = createFakeLlm([{ text: "hola" }]);

    const result = await runAgent("hi", options(llm));

    expect(result).toMatchObject({ answer: "hola", stopReason: "done", steps: 1 });
    expect(llm.calls[0]).toEqual([
      { role: "system", content: "test prompt" },
      { role: "user", content: "hi" },
    ]);
  });

  it("executes a requested tool and feeds its result back to the model", async () => {
    const llm = createFakeLlm([
      { toolCalls: [{ name: "echo", arguments: '{"text":"ping"}' }] },
      { text: "the tool said ping" },
    ]);

    const result = await runAgent("echo ping", options(llm));

    expect(result).toMatchObject({ answer: "the tool said ping", stopReason: "done", steps: 2 });
    // Second call must contain: system, user, assistant(tool_calls), tool(result).
    const second = llm.calls[1] ?? [];
    expect(second.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(second[3]).toMatchObject({ tool_call_id: "call_1" });
    expect(lastToolResult(llm)).toEqual({ echoed: "ping" });
  });

  it("answers every tool call when the model requests several in one turn", async () => {
    const llm = createFakeLlm([
      {
        toolCalls: [
          { name: "echo", arguments: '{"text":"a"}' },
          { name: "echo", arguments: '{"text":"b"}' },
        ],
      },
      { text: "done" },
    ]);

    await runAgent("two echoes", options(llm));

    const toolMessages = (llm.calls[1] ?? []).filter((m) => m.role === "tool");
    expect(toolMessages.map((m) => m.tool_call_id)).toEqual(["call_1", "call_2"]);
  });

  it.each([
    ["unknown tool", { name: "nope", arguments: "{}" }, /Unknown tool "nope"/],
    ["invalid JSON", { name: "echo", arguments: "{not json" }, /not valid JSON/],
    ["schema violation", { name: "echo", arguments: '{"text":42}' }, /Invalid arguments/],
    ["handler throws", { name: "explode", arguments: "{}" }, /boom/],
  ])("reports %s back to the model instead of throwing", async (_label, call, expected) => {
    const llm = createFakeLlm([{ toolCalls: [call] }, { text: "recovered" }]);

    const result = await runAgent("try it", options(llm));

    expect(result.stopReason).toBe("done");
    expect(lastToolResult(llm)).toEqual({ error: expect.stringMatching(expected) });
  });

  it("accepts an empty arguments string for tools without parameters", async () => {
    const llm = createFakeLlm([
      { toolCalls: [{ name: "explode", arguments: "" }] },
      { text: "ok" },
    ]);

    await runAgent("x", options(llm));

    // Reaching the handler (and its "boom") proves the empty args passed validation.
    expect(lastToolResult(llm)).toEqual({ error: "boom" });
  });

  it("stops with max_steps when the model never finishes", async () => {
    const loopForever = { toolCalls: [{ name: "echo", arguments: '{"text":"again"}' }] };
    const llm = createFakeLlm(Array(10).fill(loopForever));

    const result = await runAgent("loop", options(llm, { maxSteps: 3 }));

    expect(result).toMatchObject({ answer: "", stopReason: "max_steps", steps: 3 });
    expect(llm.calls).toHaveLength(3);
  });

  it("sums token usage across steps and estimates cost", async () => {
    const llm = createFakeLlm([
      { toolCalls: [{ name: "echo", arguments: '{"text":"x"}' }] },
      { text: "done" },
    ]);

    const result = await runAgent("x", options(llm));

    // Fake usage is 100 in / 10 out per call; prices are $1 / $2 per 1M.
    expect(result).toMatchObject({ inputTokens: 200, outputTokens: 20 });
    expect(result.estimatedCostUsd).toBeCloseTo((200 * 1 + 20 * 2) / 1_000_000);
  });

  it("emits an event for every LLM call and tool call", async () => {
    const llm = createFakeLlm([
      { toolCalls: [{ name: "echo", arguments: '{"text":"x"}' }] },
      { text: "done" },
    ]);
    const events: string[] = [];

    await runAgent("x", options(llm, { onEvent: (e) => events.push(e.type) }));

    expect(events).toEqual(["llm_call", "tool_call", "llm_call"]);
  });
});
