import type { LlmClient, LlmResponse, Message, ToolCall } from "./client.ts";

/** One scripted model turn: either a final text answer or a set of tool calls. */
export type ScriptedTurn = { text: string } | { toolCalls: Array<Omit<ToolCall, "id">> };

/**
 * A deterministic stand-in for a real model, for tests. It replays the scripted
 * turns in order and records the messages it was sent so tests can assert on them.
 */
export function createFakeLlm(turns: ScriptedTurn[]): LlmClient & { calls: Message[][] } {
  const calls: Message[][] = [];
  let next = 0;
  let callIds = 0;

  return {
    model: "fake-model",
    calls,
    async chat(messages): Promise<LlmResponse> {
      // Snapshot: the loop keeps mutating the same array after this call returns.
      calls.push(structuredClone(messages));
      const turn = turns[next++];
      if (!turn) throw new Error(`Fake LLM ran out of scripted turns (call #${next})`);

      const usage = { inputTokens: 100, outputTokens: 10 };
      if ("text" in turn) {
        return {
          message: { role: "assistant", content: turn.text },
          text: turn.text,
          toolCalls: [],
          usage,
          finishReason: "stop",
          latencyMs: 1,
        };
      }

      const toolCalls = turn.toolCalls.map((call) => ({ ...call, id: `call_${++callIds}` }));
      return {
        message: {
          role: "assistant",
          content: null,
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
          })),
        },
        text: null,
        toolCalls,
        usage,
        finishReason: "tool_calls",
        latencyMs: 1,
      };
    },
  };
}
