// `pnpm bot`: runs the Telegram bot until Ctrl+C.
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { openDb } from "../db/db.ts";
import { unattendedHuman } from "../human/Human.ts";
import { createLlmClient } from "../llm/client.ts";
import { createEmailSource } from "../sources/createEmailSource.ts";
import { createTelegramApi } from "./api.ts";
import { TelegramBot } from "./bot.ts";

try {
  process.loadEnvFile();
} catch {
  // Variables may come from the environment instead.
}
const config = loadConfig(process.env);
if (!config.telegram || config.telegram.allowedUserIds.length === 0) {
  console.error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS in .env first.");
  process.exit(1);
}

const db = openDb(config.dbPath);
const app = createApp({
  config,
  llm: createLlmClient(config.llm),
  db,
  source: createEmailSource(config),
  // Every bot run passes its chat's own human; this default is never used for chats.
  human: unattendedHuman,
});
const bot = new TelegramBot(createTelegramApi(config.telegram.token), app, {
  allowedUserIds: new Set(config.telegram.allowedUserIds),
});

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
console.error(`Bot running for ${config.telegram.allowedUserIds.length} user(s). Ctrl+C to stop.`);
await bot.run(controller.signal);
db.close();
