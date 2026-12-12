import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

const validEnv = {
  LLM_BASE_URL: "https://example.com/v1/",
  LLM_API_KEY: "test-key",
  LLM_MODEL: "some-model",
};

describe("loadConfig", () => {
  it("parses required values and applies defaults", () => {
    expect(loadConfig(validEnv)).toEqual({
      llm: { baseURL: "https://example.com/v1/", apiKey: "test-key", model: "some-model" },
      prices: { inputPer1M: 0, outputPer1M: 0 },
      maxSteps: 15,
      syncMaxSteps: 40,
      tokenBudget: 300_000,
      timezone: "America/Santo_Domingo",
      dbPath: "data/ledger.db",
      tracesDir: "traces",
      emailSource: "fixtures",
      fixturesDir: "evals/fixtures/emails",
      syncLookbackDays: 30,
      gmail: null,
      telegram: null,
    });
  });

  it("coerces numeric strings from the environment", () => {
    const config = loadConfig({ ...validEnv, MAX_STEPS: "5", PRICE_INPUT_PER_1M: "0.3" });

    expect(config.maxSteps).toBe(5);
    expect(config.prices.inputPer1M).toBe(0.3);
  });

  it("fails with a readable message naming the bad variable", () => {
    expect(() => loadConfig({ ...validEnv, LLM_API_KEY: "" })).toThrow(/LLM_API_KEY/);
    expect(() => loadConfig({ ...validEnv, MAX_STEPS: "zero" })).toThrow(/MAX_STEPS/);
  });

  it("parses Telegram ids and defaults notifications to the allowed users", () => {
    const config = loadConfig({
      ...validEnv,
      TELEGRAM_BOT_TOKEN: "t",
      TELEGRAM_ALLOWED_USER_IDS: "111, 222",
    });

    expect(config.telegram).toEqual({
      token: "t",
      allowedUserIds: [111, 222],
      notifyChatIds: [111, 222],
    });
    expect(() => loadConfig({ ...validEnv, TELEGRAM_ALLOWED_USER_IDS: "abc" })).toThrow(
      /TELEGRAM_ALLOWED_USER_IDS/,
    );
  });
});
