import { parseArgs } from "node:util";
import type { AgentResult } from "./agent/loop.ts";
import { runAgent } from "./agent/loop.ts";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db/db.ts";
import { cliHuman } from "./human/cliHuman.ts";
import { unattendedHuman } from "./human/Human.ts";
import { createLlmClient } from "./llm/client.ts";
import { createEmailSource } from "./sources/createEmailSource.ts";
import { createRegistry } from "./tools/registry.ts";
import { createGetCurrentDateTool } from "./tools/time.ts";
import { formatEvent } from "./tracing/format.ts";

const USAGE = `Usage:
  pnpm agent sync [--since YYYY-MM-DD] [--unattended]   Read new alert emails into the ledger
  pnpm agent ask "<question>"                            Ask about your spending
  pnpm agent review                                      Go through flagged transactions
  pnpm agent ping "<question>"                           Check the model connection (date tool only)

--unattended: nobody is watching (cron); questions get no answer and approvals are denied.`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      since: { type: "string" },
      unattended: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...rest] = positionals;
  const text = rest.join(" ").trim();
  if (values.help || !command) return usage(values.help ? 0 : 1);

  loadEnvFileIfPresent();
  const config = loadConfig(process.env);
  const llm = createLlmClient(config.llm);
  // Progress goes to stderr so stdout carries only the answer (easy to pipe).
  const onEvent = (event: Parameters<typeof formatEvent>[0]) => console.error(formatEvent(event));

  if (command === "ping") {
    if (!text) return usage(1);
    return report(
      await runAgent(text, {
        llm,
        tools: createRegistry([createGetCurrentDateTool(config.timezone)]),
        systemPrompt:
          "Use the available tools when they help. Answer briefly, in the user's language.",
        maxSteps: config.maxSteps,
        tokenBudget: config.tokenBudget,
        prices: config.prices,
        onEvent,
      }),
    );
  }

  const db = openDb(config.dbPath);
  try {
    const app = createApp({
      config,
      llm,
      db,
      source: createEmailSource(config),
      human: values.unattended ? unattendedHuman : cliHuman,
      onEvent,
    });
    switch (command) {
      case "sync":
        return report(await app.sync(values.since ? { since: values.since } : {}));
      case "ask":
        return text ? report(await app.ask(text)) : usage(1);
      case "review":
        return report(await app.review());
      default:
        return usage(1);
    }
  } finally {
    db.close();
  }
}

function report(result: AgentResult): number {
  console.log(`\n${result.answer || "(no answer)"}\n`);
  if (result.traceFile) console.error(`trace: ${result.traceFile}`);
  if (result.stopReason !== "done") {
    console.error(`Stopped early: ${result.stopReason}. Inspect the trace with: pnpm trace`);
    return 2;
  }
  return 0;
}

function usage(code: number): number {
  (code === 0 ? console.log : console.error)(USAGE);
  return code;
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
