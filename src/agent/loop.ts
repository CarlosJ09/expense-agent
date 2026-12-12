import { z } from "zod";
import type { LlmClient, Message, ToolCall, Usage } from "../llm/client.ts";
import { estimateCostUsd, type Prices } from "../llm/pricing.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { TraceWriter } from "../tracing/trace.ts";
import {
  type Approver,
  DEFAULT_TOOL_TIMEOUT_MS,
  denyAll,
  isOverBudget,
  withTimeout,
} from "./guardrails.ts";

export type StopReason = "done" | "max_steps" | "budget_exceeded";

/** Everything that happens in a run. Written to the trace and passed to onEvent. */
export type AgentEvent =
  | {
      type: "run_start";
      task: string;
      model: string;
      tools: string[];
      maxSteps: number;
      tokenBudget: number;
    }
  | {
      type: "llm_call";
      step: number;
      model: string;
      usage: Usage | null;
      latencyMs: number;
      finishReason: string | null;
      toolCalls: string[];
    }
  | { type: "approval"; step: number; tool: string; summary: string; approved: boolean }
  | {
      type: "tool_call";
      step: number;
      name: string;
      args: string;
      result: string;
      isError: boolean;
      durationMs: number;
    }
  | {
      type: "run_end";
      stopReason: StopReason;
      steps: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    };

export interface AgentOptions {
  llm: LlmClient;
  tools: ToolRegistry;
  systemPrompt: string;
  maxSteps: number;
  tokenBudget: number;
  prices: Prices;
  /** Decides needs_approval calls. Defaults to denying everything. */
  approve?: Approver;
  trace?: TraceWriter;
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
  traceFile: string | null;
}

type Emit = (event: AgentEvent) => void;

/**
 * The agent loop. The model decides which tools to call and when it is done;
 * this function only executes what it asks for, feeds the results back, and
 * enforces the guardrails (step limit, token budget, approvals).
 */
export async function runAgent(task: string, opts: AgentOptions): Promise<AgentResult> {
  const emit: Emit = (event) => {
    opts.trace?.write(event);
    opts.onEvent?.(event);
  };
  const approve = opts.approve ?? denyAll;

  // The model is stateless: every call receives the whole conversation so far.
  // This array IS the agent's working memory for the run.
  const messages: Message[] = [
    { role: "system", content: opts.systemPrompt },
    { role: "user", content: task },
  ];
  const totals = { inputTokens: 0, outputTokens: 0 };

  emit({
    type: "run_start",
    task,
    model: opts.llm.model,
    tools: opts.tools.specs().map((spec) => spec.function.name),
    maxSteps: opts.maxSteps,
    tokenBudget: opts.tokenBudget,
  });

  const finish = (answer: string, stopReason: StopReason, steps: number): AgentResult => {
    const result = {
      answer,
      stopReason,
      steps,
      ...totals,
      estimatedCostUsd: estimateCostUsd(totals, opts.prices),
      traceFile: opts.trace?.file ?? null,
    };
    const { answer: _answer, traceFile: _traceFile, ...summary } = result;
    emit({ type: "run_end", ...summary });
    return result;
  };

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

    // Checked after the call because we only learn the cost once it's spent;
    // stopping here prevents the NEXT, even bigger call.
    if (isOverBudget(totals, opts.tokenBudget)) {
      return finish(response.text ?? "", "budget_exceeded", step);
    }

    // The assistant turn goes into history before any tool results: the API
    // rejects a tool message whose tool_call_id has no matching preceding call.
    messages.push(response.message);

    // No tool requests means the model considers the task finished.
    if (response.toolCalls.length === 0) {
      return finish(response.text ?? "", "done", step);
    }

    // A model may request several tools in one turn; each one needs its own result.
    // They run one at a time so approvals and ask_user prompts never overlap.
    for (const call of response.toolCalls) {
      const started = performance.now();
      const { content, isError } = await executeToolCall(call, { ...opts, approve, emit, step });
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
  ctx: { tools: ToolRegistry; approve: Approver; emit: Emit; step: number },
): Promise<{ content: string; isError: boolean }> {
  const tool = ctx.tools.get(call.name);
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

  // The approval gate sits in the loop, not in the tool, so no tool can forget it.
  if (tool.risk === "needs_approval") {
    const summary =
      tool.describeCall?.(parsed.data) ?? `${tool.name}(${JSON.stringify(parsed.data)})`;
    const approved = await ctx.approve({ toolName: tool.name, args: parsed.data, summary });
    ctx.emit({ type: "approval", step: ctx.step, tool: tool.name, summary, approved });
    if (!approved) {
      return toolError(
        "Denied by the user. The change was NOT made. Don't retry it unless the user asks again.",
      );
    }
  }

  try {
    const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const result = await withTimeout(tool.handler(parsed.data), timeoutMs, tool.name);
    return { content: JSON.stringify(result ?? null), isError: false };
  } catch (err) {
    return toolError(err instanceof Error ? err.message : String(err));
  }
}

function toolError(message: string): { content: string; isError: true } {
  return { content: JSON.stringify({ error: message }), isError: true };
}
