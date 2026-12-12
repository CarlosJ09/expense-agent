import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "./agent/loop.ts";
import { createApp, LAST_SYNCED_KEY } from "./app.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db/db.ts";
import { unattendedHuman } from "./human/Human.ts";
import { createFakeLlm, type ScriptedTurn } from "./llm/fakeClient.ts";
import type { EmailSource } from "./sources/EmailSource.ts";

const source: EmailSource = {
  async search() {
    return [
      {
        id: "m1",
        from: "alertas@banco.example",
        subject: "Consumo",
        date: "2026-12-01T10:00:00-04:00",
      },
    ];
  },
  async get(id) {
    return id === "m1"
      ? {
          id,
          from: "x",
          subject: "Consumo",
          date: "2026-12-01T10:00:00-04:00",
          body: "RD$500 en Colmado",
        }
      : null;
  },
};

function setup(turns: ScriptedTurn[], env: Record<string, string> = {}) {
  const tracesDir = mkdtempSync(join(tmpdir(), "traces-"));
  const config = loadConfig({
    LLM_BASE_URL: "https://example.com",
    LLM_API_KEY: "k",
    LLM_MODEL: "m",
    TRACES_DIR: tracesDir,
    ...env,
  });
  const events: AgentEvent[] = [];
  const llm = createFakeLlm(turns);
  const app = createApp({
    config,
    llm,
    db: openDb(":memory:"),
    source,
    human: unattendedHuman,
    now: () => new Date("2026-12-10T15:00:00Z"),
    onEvent: (e) => events.push(e),
  });
  return { app, events, llm };
}

const syncTurns: ScriptedTurn[] = [
  { toolCalls: [{ name: "search_emails", arguments: '{"since":"2026-11-10"}' }] },
  { toolCalls: [{ name: "get_email", arguments: '{"id":"m1"}' }] },
  {
    toolCalls: [
      {
        name: "save_transaction",
        arguments: JSON.stringify({
          source_email_id: "m1",
          date: "2026-12-01",
          amount: 500,
          currency: "DOP",
          merchant: "Colmado",
          category: "Supermercado",
          type: "purchase",
          confidence: 0.9,
        }),
      },
    ],
  },
  { text: "1 transacción guardada." },
];

describe("sync", () => {
  it("looks back SYNC_LOOKBACK_DAYS on first run, then advances the cursor", async () => {
    const { app } = setup(syncTurns);

    const result = await app.sync();

    expect(result).toMatchObject({ stopReason: "done", since: "2026-11-10" });
    expect(app.ledger.list({}, 10)).toHaveLength(1);
    expect(app.ledger.getSyncState(LAST_SYNCED_KEY)).toBe("2026-12-10");
  });

  it("keeps the cursor when the run doesn't finish, so the window is retried", async () => {
    const { app } = setup(syncTurns, { SYNC_MAX_STEPS: "2" });

    const result = await app.sync({ since: "2026-11-01" });

    expect(result.stopReason).toBe("max_steps");
    expect(app.ledger.getSyncState(LAST_SYNCED_KEY)).toBeNull();
  });

  it("gives sync no tool that can modify stored transactions", async () => {
    const { app, events } = setup([{ text: "nothing to do" }]);

    await app.sync();

    const start = events.find((e) => e.type === "run_start");
    expect(start).toMatchObject({
      tools: ["search_emails", "get_email", "save_transaction", "ignore_email"],
    });
  });

  it("writes a JSONL trace of the run", async () => {
    const { app } = setup(syncTurns);

    const { traceFile } = await app.sync();

    const lines = readFileSync(String(traceFile), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual([
      "run_start",
      "llm_call",
      "tool_call",
      "llm_call",
      "tool_call",
      "llm_call",
      "tool_call",
      "llm_call",
      "run_end",
    ]);
    expect(lines[0]).toHaveProperty("ts");
  });
});

describe("ask", () => {
  it("routes update_transaction through the human, who can deny it", async () => {
    const { app, events } = setup([
      { toolCalls: [{ name: "update_transaction", arguments: '{"id":1,"category":"Otros"}' }] },
      { text: "No se cambió nada." },
    ]);

    await app.ask("Pon todo en Otros");

    expect(events).toContainEqual(
      expect.objectContaining({ type: "approval", tool: "update_transaction", approved: false }),
    );
  });

  it("tells the model today's date in the system prompt", async () => {
    const { app, llm } = setup([{ text: "ok" }]);

    await app.ask("hola");

    expect(String(llm.calls[0]?.[0]?.content)).toContain("Today is 2026-12-10");
  });
});
