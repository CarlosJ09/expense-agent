import { z } from "zod";
import type { LlmClient, Message, ToolCall, Usage } from "../llm/client.ts";
import { estimateCostUsd, type Prices } from "../llm/pricing.ts";
import type { ToolRegistry } from "../tools/registry.ts";

export type StopReason = "done" | "max_steps";

/** Emitted as the run progresses. The CLI prints these; Phase 1 tracing will write them to JSONL. */
export type AgentEvent =
  | {
      type: "llm_call";
      step: number;
      model: string;
      usage: Usage | null;
      latencyMs: number;
      finishReason: string | null;
      toolCalls: string[];
    }
  | {
      type: "tool_call";
      step: number;
      name: string;
      args: string;
      result: string;
      isError: boolean;
      durationMs: number;
    };

export interface AgentOptions {
  llm: LlmClient;
  tools: ToolRegistry;
  systemPrompt: string;
  maxSteps: number;
  prices: Prices;
  onEvent?: (event: AgentEvent) => void;
}

export interface AgentResult {
  answer: string;
  stopReason: StopReason;
  /** Number of LLM calls made. */
  steps: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

/**
 * The agent loop. The model decides which tools to call and when it is done;
 * this function only executes what it asks for and feeds the results back.
 */
export async function runAgent(task: string, opts: AgentOptions): Promise<AgentResult> {
  // The model is stateless: every call receives the whole conversation so far.
  // This array IS the agent's working memory for the run.
  const messages: Message[] = [
    { role: "system", content: opts.systemPrompt },
    { role: "user", content: task },
  ];
  const totals = { inputTokens: 0, outputTokens: 0 };
  const emit = opts.onEvent ?? (() => {});

  const finish = (answer: string, stopReason: StopReason, steps: number): AgentResult => ({
    answer,
    stopReason,
    steps,
    ...totals,
    estimatedCostUsd: estimateCostUsd(totals, opts.prices),
  });

  for (let step = 1; step <= opts.maxSteps; step++) {
    const response = await opts.llm.chat(messages, opts.tools.specs());
    totals.inputTokens += response.usage?.inputTokens ?? 0;
    totals.outputTokens += response.usage?.outputTokens ?? 0;
    emit({
      type: "llm_call",
      step,
      model: opts.llm.model,
      usage: response.usage,
      latencyMs: response.latencyMs,
      finishReason: response.finishReason,
      toolCalls: response.toolCalls.map((call) => call.name),
    });

    // The assistant turn goes into history before any tool results: the API
    // rejects a tool message whose tool_call_id has no matching preceding call.
    messages.push(response.message);

    // No tool requests means the model considers the task finished.
    if (response.toolCalls.length === 0) {
      return finish(response.text ?? "", "done", step);
    }

    // A model may request several tools in one turn; each one needs its own result.
    for (const call of response.toolCalls) {
      const started = performance.now();
      const { content, isError } = await executeToolCall(call, opts.tools);
      emit({
        type: "tool_call",
        step,
        name: call.name,
        args: call.arguments,
        result: content,
        isError,
        durationMs: Math.round(performance.now() - started),
      });
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }

  // Without this cap a confused model could loop (and spend tokens) forever.
  return finish("", "max_steps", opts.maxSteps);
}

/**
 * Runs one tool call and always returns a string for the model, never throws.
 * Errors are reported back to the model as data so it can correct itself
 * (fix its arguments, try another tool) instead of crashing the whole run.
 */
export async function executeToolCall(
  call: ToolCall,
  tools: ToolRegistry,
): Promise<{ content: string; isError: boolean }> {
  const tool = tools.get(call.name);
  if (!tool) return toolError(`Unknown tool "${call.name}".`);

  let rawArgs: unknown;
  try {
    // Some providers send "" instead of "{}" for tools without parameters.
    rawArgs = call.arguments.trim() === "" ? {} : JSON.parse(call.arguments);
  } catch {
    return toolError(`Arguments are not valid JSON: ${call.arguments}`);
  }

  // The JSON Schema we sent is only a hint to the model; zod is what enforces it.
  const parsed = tool.inputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return toolError(`Invalid arguments:\n${z.prettifyError(parsed.error)}`);
  }

  try {
    const result = await tool.handler(parsed.data);
    return { content: JSON.stringify(result ?? null), isError: false };
  } catch (err) {
    return toolError(err instanceof Error ? err.message : String(err));
  }
}

function toolError(message: string): { content: string; isError: true } {
  return { content: JSON.stringify({ error: message }), isError: true };
}
