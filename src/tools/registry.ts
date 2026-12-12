import { z } from "zod";
import type { ToolSpec } from "../llm/client.ts";

/**
 * How dangerous a tool is. The loop uses this to decide whether a human must
 * approve the call first (enforced in Phase 1).
 */
export type Risk = "read" | "write" | "needs_approval";

export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  /** Written for the model: what the tool does and when to use it. */
  description: string;
  inputSchema: S;
  risk: Risk;
  /** Max run time before the call fails. Defaults to DEFAULT_TOOL_TIMEOUT_MS; Infinity for tools that wait on a human. */
  timeoutMs?: number;
  // Declared with method syntax on purpose: method parameters are checked
  // bivariantly, which lets a Tool<SpecificSchema> be stored in a Tool[] list.
  handler(input: z.infer<S>): Promise<unknown>;
  /** Human-readable summary shown when asking for approval (needs_approval tools). */
  describeCall?(input: z.infer<S>): string;
}

/** Identity function that exists only so TypeScript infers the handler's input type from the schema. */
export function defineTool<S extends z.ZodObject>(tool: Tool<S>): Tool<S> {
  return tool;
}

/** Converts a tool into the JSON Schema "function" format the model understands. */
export function toToolSpec(tool: Tool): ToolSpec {
  // io: "input" describes what the model must SEND (fields with defaults are optional).
  const { $schema: _ignored, ...parameters } = z.toJSONSchema(tool.inputSchema, { io: "input" });
  return {
    type: "function",
    function: { name: tool.name, description: tool.description, parameters },
  };
}

export interface ToolRegistry {
  get(name: string): Tool | undefined;
  specs(): ToolSpec[];
}

export function createRegistry(tools: Tool[]): ToolRegistry {
  const byName = new Map<string, Tool>();
  for (const tool of tools) {
    if (byName.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
    byName.set(tool.name, tool);
  }
  // Specs never change during a run, so build them once.
  const specs = tools.map(toToolSpec);
  return {
    get: (name) => byName.get(name),
    specs: () => specs,
  };
}
