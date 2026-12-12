import { parseArgs } from "node:util";
import type { AgentResult } from "./agent/loop.ts";
import { runAgent } from "./agent/loop.ts";
import { createApp } from "./app.ts";
import { type Config, loadConfig } from "./config.ts";
import { openDb } from "./db/db.ts";
import { cliHuman } from "./human/cliHuman.ts";
import { unattendedHuman } from "./human/Human.ts";
import { createLlmClient } from "./llm/client.ts";
import { createEmailSource } from "./sources/createEmailSource.ts";
import type { EmailSource } from "./sources/EmailSource.ts";
import { authorizeGmail } from "./sources/gmailAuth.ts";
import { createTelegramApi } from "./telegram/api.ts";
import { createRegistry } from "./tools/registry.ts";
import { createGetCurrentDateTool } from "./tools/time.ts";
import { formatEvent } from "./tracing/format.ts";

const USAGE = `Usage:
  pnpm agent sync [--since YYYY-MM-DD] [--unattended] [--notify]
                                                         Read new alert emails into the ledger
  pnpm agent ask "<question>"                            Ask about your spending
  pnpm agent review                                      Go through flagged transactions
  pnpm agent ping "<question>"                           Check the model connection (date tool only)
  pnpm agent gmail-auth                                  One-time Gmail consent (read-only)
  pnpm agent emails [--since YYYY-MM-DD] [--show <id>]   List alert emails locally; no model involved

--unattended: nobody is watching (cron); questions get no answer and approvals are denied.
--notify:     send the sync summary to the Telegram chats in TELEGRAM_NOTIFY_CHAT_IDS.`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      since: { type: "string" },
      show: { type: "string" },
      unattended: { type: "boolean", default: false },
      notify: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...rest] = positionals;
  const text = rest.join(" ").trim();
  if (values.help || !command) return usage(values.help ? 0 : 1);

  loadEnvFileIfPresent();

  // These two never send anything to the model, so the real-data guard doesn't apply.
  if (command === "gmail-auth" || command === "emails") {
    // Placeholders let these run before any model is configured.
    const config = loadConfig({
      LLM_BASE_URL: "http://unused.invalid",
      LLM_API_KEY: "unused",
      LLM_MODEL: "unused",
      ...process.env,
      ALLOW_REAL_DATA: "true",
    });
    if (command === "emails")
      return listEmails(createEmailSource(config), values.since, values.show);
    if (!config.gmail)
      throw new Error("Set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_SENDERS first.");
    await authorizeGmail(config.gmail, config.gmail.tokenPath);
    return 0;
  }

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
      case "sync": {
        const result = await app.sync(values.since ? { since: values.since } : {});
        // Report first so the summary reaches the log even if Telegram is down.
        const code = report(result);
        if (values.notify) await notifySync(config, result, app.ledger.listNeedsReview().length);
        return code;
      }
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

async function listEmails(source: EmailSource, since = "2000-01-01", show?: string) {
  if (show) {
    const email = await source.get(show);
    if (!email) throw new Error(`No email with id ${show}`);
    console.log(
      `From: ${email.from}\nSubject: ${email.subject}\nDate: ${email.date}\n\n${email.body}`,
    );
    return 0;
  }
  for (const email of await source.search({ since, limit: 50 })) {
    console.log(`${email.id}  ${email.date}  ${email.from}  ${email.subject}`);
  }
  return 0;
}

/** Sends the scheduled sync's summary to Telegram so both users see it without asking. */
async function notifySync(config: Config, result: AgentResult, pendingReview: number) {
  if (!config.telegram) throw new Error("--notify needs TELEGRAM_BOT_TOKEN in .env");
  const api = createTelegramApi(config.telegram.token);
  const lines = [`🗓️ Sincronización diaria\n\n${result.answer || "(sin resumen)"}`];
  if (result.stopReason !== "done")
    lines.push(`⚠️ Se detuvo antes de terminar (${result.stopReason}).`);
  if (pendingReview > 0)
    lines.push(`🔎 ${pendingReview} transacción(es) por revisar: envía /review`);
  for (const chatId of config.telegram.notifyChatIds) {
    await api.sendMessage(chatId, lines.join("\n\n"));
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
