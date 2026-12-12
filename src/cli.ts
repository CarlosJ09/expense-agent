import { type AgentEvent, runAgent } from "./agent/loop.ts";
import { SYSTEM_PROMPT } from "./agent/systemPrompt.ts";
import { loadConfig } from "./config.ts";
import { createLlmClient } from "./llm/client.ts";
import { createRegistry } from "./tools/registry.ts";
import { createGetCurrentDateTool } from "./tools/time.ts";

const USAGE = `Usage:
  pnpm agent ping "<question>"   Run the agent with only the get_current_date tool`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const question = rest.join(" ").trim();
  if (command !== "ping" || question === "") {
    console.error(USAGE);
    return 1;
  }

  loadEnvFileIfPresent();
  const config = loadConfig(process.env);

  const result = await runAgent(question, {
    llm: createLlmClient(config.llm),
    tools: createRegistry([createGetCurrentDateTool(config.timezone)]),
    systemPrompt: SYSTEM_PROMPT,
    maxSteps: config.maxSteps,
    prices: config.prices,
    onEvent: printEvent,
  });

  console.log(`\n${result.answer}\n`);
  console.error(
    `stop=${result.stopReason} steps=${result.steps} ` +
      `tokens(in=${result.inputTokens}, out=${result.outputTokens}) ` +
      `cost≈$${result.estimatedCostUsd.toFixed(6)}`,
  );
  return result.stopReason === "done" ? 0 : 2;
}

// Progress goes to stderr so stdout carries only the answer (easy to pipe).
function printEvent(event: AgentEvent): void {
  if (event.type === "llm_call") {
    const usage = event.usage
      ? `${event.usage.inputTokens}→${event.usage.outputTokens} tok`
      : "no usage";
    const wants =
      event.toolCalls.length > 0 ? `wants: ${event.toolCalls.join(", ")}` : "final answer";
    console.error(`[step ${event.step}] llm ${event.latencyMs}ms, ${usage}, ${wants}`);
  } else {
    const status = event.isError ? "ERROR" : "ok";
    console.error(
      `[step ${event.step}]   ${event.name}(${event.args}) ${status} → ${event.result}`,
    );
  }
}

// Node 24 can read .env natively, so we don't need the dotenv package.
// A missing file is fine: variables may come from the real environment (e.g. CI).
function loadEnvFileIfPresent(): void {
  try {
    process.loadEnvFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
