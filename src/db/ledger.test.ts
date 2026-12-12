import { beforeEach, describe, expect, it } from "vitest";
import type { NewTransaction } from "../domain.ts";
import { openDb } from "./db.ts";
import { createLedger, type Ledger } from "./ledger.ts";

function tx(overrides: Partial<NewTransaction> = {}): NewTransaction {
  return {
    sourceEmailId: "email-1",
    date: "2026-11-05",
    amountCents: 125050,
    currency: "DOP",
    merchant: "Supermercado La Canasta",
    category: "Supermercado",
    type: "purchase",
    reference: "A1",
    confidence: 0.95,
    ...overrides,
  };
}

let ledger: Ledger;
beforeEach(() => {
  ledger = createLedger(openDb(":memory:"), () => new Date("2026-12-01T12:00:00Z"));
});

describe("save", () => {
  it("stores a confident, complete transaction as ok", () => {
    const outcome = ledger.save(tx());

    expect(outcome).toMatchObject({
      kind: "saved",
      transaction: { id: 1, status: "ok", reviewReason: null, amountCents: 125050 },
    });
  });

  it("rejects a second transaction from the same email", () => {
    ledger.save(tx());

    expect(ledger.save(tx({ reference: "other" }))).toEqual({
      kind: "duplicate_email",
      existingId: 1,
    });
  });

  it("drops an exact duplicate alert (same reference) and marks the email processed", () => {
    ledger.save(tx());

    expect(ledger.save(tx({ sourceEmailId: "email-2" }))).toEqual({
      kind: "duplicate_reference",
      existingId: 1,
    });
    expect(ledger.processedEmailIds(["email-2"])).toEqual(new Set(["email-2"]));
    expect(ledger.list({}, 10)).toHaveLength(1);
  });

  it("flags a probable duplicate (same amount, date, merchant; different reference)", () => {
    ledger.save(tx());

    const outcome = ledger.save(
      tx({ sourceEmailId: "email-2", reference: "B2", merchant: "SUPERMERCADO LA CANASTA" }),
    );

    expect(outcome).toMatchObject({
      kind: "saved",
      transaction: { status: "needs_review", reviewReason: "probable duplicate of transaction #1" },
    });
  });

  it("flags low confidence and missing fields, keeping the missing ones null", () => {
    const outcome = ledger.save(tx({ merchant: null, confidence: 0.5 }));

    expect(outcome).toMatchObject({
      kind: "saved",
      transaction: {
        merchant: null,
        status: "needs_review",
        reviewReason: "missing merchant; low confidence (0.5)",
      },
    });
  });
});

describe("queries", () => {
  beforeEach(() => {
    ledger.save(tx({ sourceEmailId: "e1", reference: "1", amountCents: 100000 }));
    ledger.save(
      tx({ sourceEmailId: "e2", reference: "2", amountCents: 50000, date: "2026-11-20" }),
    );
    ledger.save(
      tx({
        sourceEmailId: "e3",
        reference: "3",
        amountCents: 20000,
        type: "refund",
        date: "2026-11-21",
      }),
    );
    ledger.save(
      tx({
        sourceEmailId: "e4",
        reference: "4",
        amountCents: 1599,
        currency: "USD",
        merchant: "StreamFlix",
        category: "Suscripciones",
      }),
    );
    ledger.save(
      tx({
        sourceEmailId: "e5",
        reference: "5",
        amountCents: 300000,
        date: "2026-10-30",
        merchant: "Farmacia",
      }),
    );
  });

  it("sums net spend (purchases minus refunds) separately per currency", () => {
    const rows = ledger.aggregate(
      { dateFrom: "2026-11-01", dateTo: "2026-11-30" },
      "none",
      "net",
      10,
    );

    expect(rows).toEqual([
      { group: "all", currency: "DOP", netCents: 130000, count: 3, needsReviewCount: 0 },
      { group: "all", currency: "USD", netCents: 1599, count: 1, needsReviewCount: 0 },
    ]);
  });

  it("groups by category and month", () => {
    const byCategory = ledger.aggregate({ currency: "DOP" }, "category", "net", 10);
    const byMonth = ledger.aggregate({ currency: "DOP" }, "month", "net", 10);

    expect(byCategory.map((r) => [r.group, r.netCents])).toEqual([["Supermercado", 430000]]);
    expect(byMonth.map((r) => [r.group, r.netCents])).toEqual([
      ["2026-10", 300000],
      ["2026-11", 130000],
    ]);
  });

  it("matches merchants case-insensitively by substring, treating wildcards literally", () => {
    expect(ledger.list({ merchant: "canasta" }, 10)).toHaveLength(3);
    expect(ledger.list({ merchant: "%" }, 10)).toHaveLength(0);
  });

  it("treats a malicious-looking filter value as plain data", () => {
    expect(ledger.list({ merchant: "'; DROP TABLE transactions; --" }, 10)).toEqual([]);
    expect(ledger.list({}, 10)).toHaveLength(5);
  });

  it("lists newest first and honors the limit", () => {
    expect(ledger.list({}, 2).map((t) => t.sourceEmailId)).toEqual(["e3", "e2"]);
  });
});

describe("update", () => {
  it("changes fields and clears the review reason when marked ok", () => {
    ledger.save(tx({ confidence: 0.4 }));

    const result = ledger.update(1, { category: "Comida", status: "ok" });

    expect(result?.before).toMatchObject({ category: "Supermercado", status: "needs_review" });
    expect(result?.after).toMatchObject({ category: "Comida", status: "ok", reviewReason: null });
  });

  it("returns null for an unknown id", () => {
    expect(ledger.update(99, { status: "ok" })).toBeNull();
  });
});

describe("sync state", () => {
  it("stores and overwrites values", () => {
    expect(ledger.getSyncState("last_synced_at")).toBeNull();
    ledger.setSyncState("last_synced_at", "2026-11-01");
    ledger.setSyncState("last_synced_at", "2026-12-01");
    expect(ledger.getSyncState("last_synced_at")).toBe("2026-12-01");
  });
});
