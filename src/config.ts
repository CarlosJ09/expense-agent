import { z } from "zod";
import { DEFAULT_MAX_STEPS, DEFAULT_TOKEN_BUDGET } from "./agent/guardrails.ts";

const idList = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  )
  .pipe(
    z.array(
      z
        .string()
        .regex(/^-?\d+$/, "must be numeric ids")
        .transform(Number),
    ),
  );

// Every setting the app reads from the environment lives here, validated once at
// startup. A typo in .env then fails loudly with a clear message instead of
// surfacing later as a confusing 401 or NaN cost.
const EnvSchema = z.object({
  LLM_BASE_URL: z.url(),
  LLM_API_KEY: z.string().min(1, "is required (see .env.example)"),
  LLM_MODEL: z.string().min(1),
  PRICE_INPUT_PER_1M: z.coerce.number().nonnegative().default(0),
  PRICE_OUTPUT_PER_1M: z.coerce.number().nonnegative().default(0),

  MAX_STEPS: z.coerce.number().int().positive().default(DEFAULT_MAX_STEPS),
  // A sync reads and saves many emails, so it gets its own, larger step limit.
  SYNC_MAX_STEPS: z.coerce.number().int().positive().default(40),
  TOKEN_BUDGET: z.coerce.number().int().positive().default(DEFAULT_TOKEN_BUDGET),

  TIMEZONE: z.string().default("America/Santo_Domingo"),
  DB_PATH: z.string().default("data/ledger.db"),
  TRACES_DIR: z.string().default("traces"),

  EMAIL_SOURCE: z.enum(["fixtures", "gmail"]).default("fixtures"),
  FIXTURES_DIR: z.string().default("evals/fixtures/emails"),
  /** How far back the first sync looks when there is no previous sync. */
  SYNC_LOOKBACK_DAYS: z.coerce.number().int().positive().default(30),

  GMAIL_CLIENT_ID: z.string().optional(),
  GMAIL_CLIENT_SECRET: z.string().optional(),
  /** Comma-separated sender addresses of the bank alerts. Nothing else is ever read. */
  GMAIL_SENDERS: z.string().optional(),
  GMAIL_TOKEN_PATH: z.string().default("data/gmail-token.json"),
  /**
   * Explicit confirmation that the configured model is on a tier that does not
   * train on your data. Required before real emails are sent to it.
   */
  ALLOW_REAL_DATA: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  TELEGRAM_BOT_TOKEN: z.string().optional(),
  /** Comma-separated Telegram user ids allowed to use the bot. */
  TELEGRAM_ALLOWED_USER_IDS: idList,
  /** Chats that receive scheduled-sync summaries. Defaults to the allowed users' private chats. */
  TELEGRAM_NOTIFY_CHAT_IDS: idList,
});

const GmailRequired = ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_SENDERS"] as const;

export interface Config {
  llm: { baseURL: string; apiKey: string; model: string };
  prices: { inputPer1M: number; outputPer1M: number };
  maxSteps: number;
  syncMaxSteps: number;
  tokenBudget: number;
  timezone: string;
  dbPath: string;
  tracesDir: string;
  emailSource: "fixtures" | "gmail";
  fixturesDir: string;
  syncLookbackDays: number;
  gmail: { clientId: string; clientSecret: string; senders: string[]; tokenPath: string } | null;
  telegram: { token: string; allowedUserIds: number[]; notifyChatIds: number[] } | null;
}

// Takes the env as a parameter (instead of reading process.env directly) so
// tests can pass a plain object.
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;

  // Privacy rule from the spec: real bank emails never go to a free tier.
  if (e.EMAIL_SOURCE === "gmail") {
    const missing = GmailRequired.filter((key) => !e[key]);
    if (missing.length > 0) {
      throw new Error(`Invalid configuration: EMAIL_SOURCE=gmail needs ${missing.join(", ")}`);
    }
    if (!e.ALLOW_REAL_DATA) {
      throw new Error(
        "Refusing to send real emails to the model: set ALLOW_REAL_DATA=true only after " +
          "switching LLM_* to a paid tier that does not use your data for training.",
      );
    }
  }
  const gmail =
    e.GMAIL_CLIENT_ID && e.GMAIL_CLIENT_SECRET && e.GMAIL_SENDERS
      ? {
          clientId: e.GMAIL_CLIENT_ID,
          clientSecret: e.GMAIL_CLIENT_SECRET,
          senders: e.GMAIL_SENDERS.split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          tokenPath: e.GMAIL_TOKEN_PATH,
        }
      : null;

  return {
    llm: { baseURL: e.LLM_BASE_URL, apiKey: e.LLM_API_KEY, model: e.LLM_MODEL },
    prices: { inputPer1M: e.PRICE_INPUT_PER_1M, outputPer1M: e.PRICE_OUTPUT_PER_1M },
    maxSteps: e.MAX_STEPS,
    syncMaxSteps: e.SYNC_MAX_STEPS,
    tokenBudget: e.TOKEN_BUDGET,
    timezone: e.TIMEZONE,
    dbPath: e.DB_PATH,
    tracesDir: e.TRACES_DIR,
    emailSource: e.EMAIL_SOURCE,
    fixturesDir: e.FIXTURES_DIR,
    syncLookbackDays: e.SYNC_LOOKBACK_DAYS,
    gmail,
    telegram: e.TELEGRAM_BOT_TOKEN
      ? {
          token: e.TELEGRAM_BOT_TOKEN,
          allowedUserIds: e.TELEGRAM_ALLOWED_USER_IDS,
          notifyChatIds:
            e.TELEGRAM_NOTIFY_CHAT_IDS.length > 0
              ? e.TELEGRAM_NOTIFY_CHAT_IDS
              : e.TELEGRAM_ALLOWED_USER_IDS,
        }
      : null,
  };
}
