import { styleText } from "node:util";
import type { AgentEvent } from "../agent/loop.ts";

const MAX_INLINE = 160;

function clip(text: string, max = MAX_INLINE): string {
  const oneLine = text.replace(/\s+/g, " ");
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/** One human-readable line per event. Shared by the live CLI output and `pnpm trace`. */
export function formatEvent(event: AgentEvent): string {
  switch (event.type) {
    case "run_start":
      return styleText("bold", `▶ ${event.model} | tools: ${event.tools.join(", ")}`);
    case "llm_call": {
      const usage = event.usage
        ? `${event.usage.inputTokens}→${event.usage.outputTokens} tok`
        : "no usage";
      const wants =
        event.toolCalls.length > 0 ? `calls ${event.toolCalls.join(", ")}` : "final answer";
      return styleText("dim", `[${event.step}] llm ${event.latencyMs}ms, ${usage}: `) + wants;
    }
    case "approval": {
      const verdict = event.approved ? styleText("green", "APPROVED") : styleText("red", "DENIED");
      return `[${event.step}]   approval ${verdict}: ${event.summary}`;
    }
    case "tool_call": {
      const status = event.isError ? styleText("red", "error") : styleText("green", "ok");
      return `[${event.step}]   ${styleText("cyan", event.name)}(${clip(event.args, 80)}) ${status} ${event.durationMs}ms → ${styleText("dim", clip(event.result))}`;
    }
    case "run_end":
      return styleText(
        "bold",
        `■ ${event.stopReason} | steps ${event.steps} | tokens in ${event.inputTokens} out ${event.outputTokens} | ≈$${event.estimatedCostUsd.toFixed(5)}`,
      );
  }
}
