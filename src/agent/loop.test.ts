import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createFakeLlm } from "../llm/fakeClient.ts";
import { createRegistry, defineTool } from "../tools/registry.ts";
import { type AgentEvent, type AgentOptions, runAgent } from "./loop.ts";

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

const slowTool = defineTool({
  name: "slow",
  description: "Never finishes.",
  inputSchema: z.object({}),
  risk: "read",
  timeoutMs: 20,
  handler: () => new Promise(() => {}),
});

const dangerousHandler = vi.fn(async () => ({ changed: true }));
const dangerousTool = defineTool({
  name: "change_things",
  description: "Changes stored data.",
  inputSchema: z.object({ id: z.number() }),
  risk: "needs_approval",
  describeCall: ({ id }) => `change #${id}`,
  handler: dangerousHandler,
});

function options(llm: AgentOptions["llm"], overrides: Partial<AgentOptions> = {}): AgentOptions {
  return {
    llm,
    tools: createRegistry([echoTool, failingTool, slowTool, dangerousTool]),
    systemPrompt: "test prompt",
    maxSteps: 5,
    tokenBudget: 1_000_000,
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

    expect(result).toMatchObject({ answer: "hola", stopReason: "done", steps: 1, traceFile: null });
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
    ["tool timeout", { name: "slow", arguments: "{}" }, /slow timed out after 20ms/],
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
});

describe("guardrails", () => {
  it("stops with max_steps when the model never finishes", async () => {
    const loopForever = { toolCalls: [{ name: "echo", arguments: '{"text":"again"}' }] };
    const llm = createFakeLlm(Array(10).fill(loopForever));

    const result = await runAgent("loop", options(llm, { maxSteps: 3 }));

    expect(result).toMatchObject({ answer: "", stopReason: "max_steps", steps: 3 });
    expect(llm.calls).toHaveLength(3);
  });

  it("stops with budget_exceeded once cumulative tokens pass the budget", async () => {
    const loopForever = { toolCalls: [{ name: "echo", arguments: '{"text":"again"}' }] };
    const llm = createFakeLlm(Array(10).fill(loopForever));

    // Fake usage is 110 tokens per call: the third call crosses 300.
    const result = await runAgent("loop", options(llm, { tokenBudget: 300 }));

    expect(result).toMatchObject({ stopReason: "budget_exceeded", steps: 3 });
    expect(llm.calls).toHaveLength(3);
  });

  it("denies needs_approval tools by default and tells the model", async () => {
    dangerousHandler.mockClear();
    const llm = createFakeLlm([
      { toolCalls: [{ name: "change_things", arguments: '{"id":7}' }] },
      { text: "ok, not changed" },
    ]);

    await runAgent("change #7", options(llm));

    expect(dangerousHandler).not.toHaveBeenCalled();
    expect(lastToolResult(llm)).toEqual({ error: expect.stringMatching(/Denied by the user/) });
  });

  it("runs needs_approval tools only after the approver says yes", async () => {
    dangerousHandler.mockClear();
    const approve = vi.fn(async () => true);
    const llm = createFakeLlm([
      { toolCalls: [{ name: "change_things", arguments: '{"id":7}' }] },
      { text: "changed" },
    ]);

    await runAgent("change #7", options(llm, { approve }));

    expect(approve).toHaveBeenCalledWith({
      toolName: "change_things",
      args: { id: 7 },
      summary: "change #7",
    });
    expect(dangerousHandler).toHaveBeenCalledOnce();
    expect(lastToolResult(llm)).toEqual({ changed: true });
  });

  it("never asks for approval when the arguments are invalid", async () => {
    const approve = vi.fn(async () => true);
    const llm = createFakeLlm([
      { toolCalls: [{ name: "change_things", arguments: '{"id":"x"}' }] },
      { text: "ok" },
    ]);

    await runAgent("x", options(llm, { approve }));

    expect(approve).not.toHaveBeenCalled();
  });
});

describe("accounting and events", () => {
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

  it("emits run_start, every call, approvals and run_end, also to the trace", async () => {
    const llm = createFakeLlm([
      { toolCalls: [{ name: "change_things", arguments: '{"id":1}' }] },
      { text: "done" },
    ]);
    const events: AgentEvent[] = [];
    const traced: AgentEvent[] = [];

    const result = await runAgent(
      "x",
      options(llm, {
        onEvent: (e) => events.push(e),
        trace: { file: "trace.jsonl", write: (e) => traced.push(e) },
      }),
    );

    expect(events.map((e) => e.type)).toEqual([
      "run_start",
      "llm_call",
      "approval",
      "tool_call",
      "llm_call",
      "run_end",
    ]);
    expect(traced).toEqual(events);
    expect(result.traceFile).toBe("trace.jsonl");
    expect(events.at(-1)).toMatchObject({ type: "run_end", stopReason: "done", steps: 2 });
  });
});
