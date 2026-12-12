import OpenAI from "openai";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionFunctionTool,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";

// We reuse the OpenAI wire types because every provider we target speaks this
// format. Nothing outside src/llm should need to import from "openai".
export type Message = ChatCompletionMessageParam;
export type ToolSpec = ChatCompletionFunctionTool;

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string exactly as the model produced it. It may be invalid JSON. */
  arguments: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface LlmResponse {
  /**
   * The assistant message to append to the conversation as-is. Providers may
   * attach extra fields (e.g. Gemini's "thought signatures" on tool calls) that
   * must be echoed back verbatim, so we never rebuild this message ourselves.
   */
  message: ChatCompletionAssistantMessageParam;
  text: string | null;
  toolCalls: ToolCall[];
  /** null when the provider didn't report usage for this call. */
  usage: Usage | null;
  finishReason: string | null;
  latencyMs: number;
}

/** The only thing the agent loop knows about the model. Tests implement this with a fake. */
export interface LlmClient {
  readonly model: string;
  chat(messages: Message[], tools: ToolSpec[]): Promise<LlmResponse>;
}

export function createLlmClient(opts: {
  baseURL: string;
  apiKey: string;
  model: string;
}): LlmClient {
  const openai = new OpenAI({
    baseURL: opts.baseURL,
    apiKey: opts.apiKey,
    // The SDK's default timeout is 10 minutes, far too long for an interactive CLI.
    // Its built-in retries (with backoff) absorb free-tier 429s and transient 5xx.
    timeout: 60_000,
    maxRetries: 2,
  });

  return {
    model: opts.model,
    async chat(messages, tools) {
      const started = performance.now();
      const completion = await openai.chat.completions.create({
        model: opts.model,
        messages,
        // Some providers reject an empty tools array, so omit the field instead.
        ...(tools.length > 0 ? { tools } : {}),
      });
      const latencyMs = Math.round(performance.now() - started);

      const choice = completion.choices[0];
      if (!choice) throw new Error("LLM returned no choices");

      const toolCalls: ToolCall[] = (choice.message.tool_calls ?? [])
        // "custom" tool calls are an OpenAI-only feature we never register.
        .filter((call) => call.type === "function")
        .map((call) => ({
          id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        }));

      return {
        message: choice.message as ChatCompletionAssistantMessageParam,
        text: choice.message.content,
        toolCalls,
        usage: completion.usage
          ? {
              inputTokens: completion.usage.prompt_tokens,
              outputTokens: completion.usage.completion_tokens,
            }
          : null,
        finishReason: choice.finish_reason,
        latencyMs,
      };
    },
  };
}
