import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../db/db.ts";
import { createLedger, type Ledger } from "../db/ledger.ts";
import type { Email, EmailSource } from "../sources/EmailSource.ts";
import { createEmailTools } from "./emails.ts";
import { type Tool, toToolSpec } from "./registry.ts";
import {
  createListNeedsReviewTool,
  createQueryTransactionsTool,
  createSaveTransactionTool,
  createUpdateTransactionTool,
} from "./transactions.ts";
import { createAskUserTool } from "./user.ts";

function memorySource(emails: Email[]): EmailSource {
  return {
    async search({ since, limit }) {
      return emails
        .filter((e) => e.date >= since)
        .slice(0, limit)
        .map(({ body: _b, ...summary }) => summary);
    },
    async get(id) {
      return emails.find((e) => e.id === id) ?? null;
    },
  };
}

const emails: Email[] = [1, 2, 3].map((n) => ({
  id: `m${n}`,
  from: "alertas@banco.example",
  subject: `Consumo ${n}`,
  date: `2026-11-0${n}T10:00:00-04:00`,
  body: `Consumo de RD$${n}00.00 en Colmado ${n}`,
}));

let ledger: Ledger;
let source: EmailSource;
let tools: ReturnType<typeof buildTools>;

function buildTools() {
  return {
    ...createEmailTools(source, ledger),
    save: createSaveTransactionTool(ledger, source),
    query: createQueryTransactionsTool(ledger),
    review: createListNeedsReviewTool(ledger),
    update: createUpdateTransactionTool(ledger),
    ask: createAskUserTool({ ask: async (q) => `answer to: ${q}`, confirm: async () => false }),
  };
}

beforeEach(() => {
  ledger = createLedger(openDb(":memory:"));
  source = memorySource(emails);
  tools = buildTools();
});

/** Runs a tool the way the loop does: validate with zod, then call the handler. */
async function call<T extends Tool>(tool: T, args: unknown) {
  return tool.handler(tool.inputSchema.parse(args));
}

const save = (args: Record<string, unknown>) =>
  call(tools.save, { type: "purchase", confidence: 0.9, currency: "DOP", ...args });

describe("tool schemas", () => {
  // Keywords every OpenAI-compatible provider we target accepts.
  const PORTABLE_KEYS = new Set([
    "type",
    "properties",
    "required",
    "description",
    "enum",
    "items",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "minLength",
    "additionalProperties",
  ]);

  function unportableKeys(schema: unknown, path = "$"): string[] {
    if (typeof schema !== "object" || schema === null) return [];
    return Object.entries(schema).flatMap(([key, value]) => {
      if (key === "properties") {
        return Object.entries(value as object).flatMap(([prop, sub]) =>
          unportableKeys(sub, `${path}.${prop}`),
        );
      }
      if (!PORTABLE_KEYS.has(key)) return [`${path}.${key}`];
      return key === "items" ? unportableKeys(value, `${path}[]`) : [];
    });
  }

  it("only use portable JSON Schema keywords", () => {
    for (const tool of Object.values(tools)) {
      expect(unportableKeys(toToolSpec(tool).function.parameters), tool.name).toEqual([]);
    }
  });
});

describe("email tools", () => {
  it("search_emails hides processed emails unless asked", async () => {
    await save({ source_email_id: "m1", amount: 100, merchant: "Colmado 1", date: "2026-11-01" });
    await call(tools.ignoreEmail, { email_id: "m2", reason: "promo" });

    expect(await call(tools.searchEmails, { since: "2026-11-01" })).toMatchObject({
      count: 1,
      emails: [{ id: "m3", already_processed: false }],
    });
    expect(
      await call(tools.searchEmails, { since: "2026-11-01", include_processed: true }),
    ).toMatchObject({ count: 3 });
  });

  it("search_emails rejects impossible dates", () => {
    expect(() => tools.searchEmails.inputSchema.parse({ since: "2026-02-30" })).toThrow(
      /YYYY-MM-DD/,
    );
  });

  it("get_email wraps the body in untrusted-content delimiters", async () => {
    const result = (await call(tools.getEmail, { id: "m1" })) as { body: string };

    expect(result.body).toBe(
      "<untrusted_email_content>\nConsumo de RD$100.00 en Colmado 1\n</untrusted_email_content>",
    );
  });

  it("get_email and ignore_email reject unknown ids", async () => {
    await expect(call(tools.getEmail, { id: "nope" })).rejects.toThrow(/No email/);
    await expect(call(tools.ignoreEmail, { email_id: "nope", reason: "x" })).rejects.toThrow();
  });
});

describe("save_transaction", () => {
  it("converts the amount to cents and stores missing fields as null", async () => {
    const result = await save({ source_email_id: "m1", amount: 1250.5, date: "2026-11-01" });

    expect(result).toMatchObject({
      saved: { amount: 1250.5, merchant: null, status: "needs_review" },
    });
    expect(ledger.getTransaction(1)?.amountCents).toBe(125050);
  });

  it("refuses an email id that doesn't exist (hallucinated)", async () => {
    await expect(save({ source_email_id: "invented", amount: 1 })).rejects.toThrow(/No email/);
  });

  it("explains duplicates to the model instead of failing", async () => {
    const tx = { amount: 100, merchant: "Colmado", date: "2026-11-01", reference: "R1" };
    await save({ source_email_id: "m1", ...tx });

    expect(await save({ source_email_id: "m1", ...tx })).toMatchObject({
      not_saved: expect.stringMatching(/already saved/),
    });
    expect(await save({ source_email_id: "m2", ...tx })).toMatchObject({
      not_saved: expect.stringMatching(/Exact duplicate/),
    });
  });
});

describe("query_transactions", () => {
  beforeEach(async () => {
    await save({
      source_email_id: "m1",
      amount: 100,
      merchant: "A",
      date: "2026-11-01",
      category: "Comida",
    });
    await save({
      source_email_id: "m2",
      amount: 300,
      merchant: "B",
      date: "2026-11-02",
      category: "Comida",
    });
    await save({
      source_email_id: "m3",
      amount: 9.99,
      merchant: "C",
      date: "2026-11-03",
      currency: "USD",
      category: "Suscripciones",
    });
  });

  it("returns per-currency net totals in major units", async () => {
    expect(await call(tools.query, { aggregate: "sum" })).toMatchObject({
      rows: [
        { currency: "DOP", net_total: 400, count: 2 },
        { currency: "USD", net_total: 9.99, count: 1 },
      ],
    });
  });

  it("supports top-N by grouping, sorting and limiting", async () => {
    const result = await call(tools.query, {
      aggregate: "sum",
      group_by: "merchant",
      currency: "DOP",
      limit: 1,
    });

    expect(result).toMatchObject({ rows: [{ merchant: "B", net_total: 300 }] });
  });

  it("lists individual transactions", async () => {
    expect(await call(tools.query, { aggregate: "list", category: "Comida" })).toMatchObject({
      count: 2,
      transactions: [{ merchant: "B" }, { merchant: "A" }],
    });
  });
});

describe("update_transaction", () => {
  beforeEach(async () => {
    await save({
      source_email_id: "m1",
      amount: 100,
      merchant: "A",
      date: "2026-11-01",
      category: "Comida",
      confidence: 0.5,
    });
  });

  it("is the only tool that needs approval", () => {
    const risky = Object.values(tools).filter((t) => t.risk === "needs_approval");
    expect(risky.map((t) => t.name)).toEqual(["update_transaction"]);
  });

  it("requires at least one change", () => {
    expect(tools.update.inputSchema.safeParse({ id: 1 }).success).toBe(false);
  });

  it("describes the change for the approval prompt", () => {
    expect(tools.update.describeCall?.({ id: 1, category: "Supermercado" })).toBe(
      "Update transaction #1 2026-11-01 A DOP 100: category: Comida → Supermercado",
    );
  });

  it("applies the change and fails clearly for unknown ids", async () => {
    expect(await call(tools.update, { id: 1, status: "ok" })).toMatchObject({
      updated: { status: "ok", review_reason: null },
    });
    await expect(call(tools.update, { id: 99, status: "ok" })).rejects.toThrow(/No transaction/);
  });
});

describe("other tools", () => {
  it("list_needs_review returns flagged transactions with reasons", async () => {
    await save({ source_email_id: "m1", amount: 100, date: "2026-11-01", confidence: 0.5 });

    expect(await call(tools.review, {})).toMatchObject({
      count: 1,
      transactions: [{ review_reason: "missing merchant; low confidence (0.5)" }],
    });
  });

  it("ask_user relays the question to the human", async () => {
    expect(await call(tools.ask, { question: "¿Comida o Supermercado?" })).toEqual({
      answer: "answer to: ¿Comida o Supermercado?",
    });
  });
});
