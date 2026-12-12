import { z } from "zod";
import { DEFAULT_MAX_STEPS, DEFAULT_TOKEN_BUDGET } from "./agent/guardrails.ts";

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
});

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
}

// Takes the env as a parameter (instead of reading process.env directly) so
// tests can pass a plain object.
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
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
  };
}
