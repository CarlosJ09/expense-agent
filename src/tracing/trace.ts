import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent } from "../agent/loop.ts";

export interface TraceWriter {
  readonly file: string;
  write(event: AgentEvent): void;
}

const MAX_RESULT_CHARS = 2_000;

/**
 * One JSONL file per run: one event per line, so a crashed run still leaves a
 * readable trace up to the crash, and files can be grepped or loaded into tools.
 */
export function createTraceWriter(dir: string, label: string, now = () => new Date()): TraceWriter {
  mkdirSync(dir, { recursive: true });
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  const file = join(dir, `${stamp}-${label}.jsonl`);
  return {
    file,
    write(event) {
      const line = { ts: now().toISOString(), ...summarize(event) };
      appendFileSync(file, `${JSON.stringify(line)}\n`);
    },
  };
}

// Tool results can be large (a page of emails); the trace keeps a summary.
function summarize(event: AgentEvent): AgentEvent {
  if (event.type !== "tool_call" || event.result.length <= MAX_RESULT_CHARS) return event;
  return {
    ...event,
    result: `${event.result.slice(0, MAX_RESULT_CHARS)}… [${event.result.length} chars]`,
  };
}
