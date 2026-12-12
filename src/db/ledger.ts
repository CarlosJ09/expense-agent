import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  type Category,
  type Currency,
  type NewTransaction,
  reviewReasons,
  type Transaction,
  type TxStatus,
  type TxType,
} from "../domain.ts";

export type SaveOutcome =
  | { kind: "saved"; transaction: Transaction }
  | { kind: "duplicate_email"; existingId: number }
  | { kind: "duplicate_reference"; existingId: number };

export interface TransactionFilter {
  dateFrom?: string;
  dateTo?: string;
  category?: Category;
  merchant?: string;
  currency?: Currency;
  type?: TxType;
  status?: TxStatus;
}

export type GroupBy = "category" | "merchant" | "month" | "none";

export interface AggregateRow {
  group: string;
  currency: Currency | null;
  /** Purchases minus refunds, in cents. "other" transactions count as 0. */
  netCents: number;
  count: number;
  needsReviewCount: number;
}

export interface TransactionChanges {
  category?: Category;
  merchant?: string;
  status?: TxStatus;
}

/**
 * All SQL lives here. Tools call these methods; the model never sees or writes SQL.
 * Every value reaches SQLite as a bound parameter, never by string concatenation.
 */
export function createLedger(db: DatabaseSync, now: () => Date = () => new Date()) {
  const timestamp = () => now().toISOString();

  function getTransaction(id: number): Transaction | null {
    const row = db.prepare("SELECT * FROM transactions WHERE id = ?").get(id);
    return row ? toTransaction(row) : null;
  }

  function findByEmail(sourceEmailId: string): number | null {
    const row = db
      .prepare("SELECT id FROM transactions WHERE source_email_id = ?")
      .get(sourceEmailId);
    return row ? Number(row.id) : null;
  }

  // Same reference number, amount and date: the bank sent the same alert twice.
  function findExactDuplicate(tx: NewTransaction): number | null {
    if (tx.reference === null || tx.amountCents === null || tx.date === null) return null;
    const row = db
      .prepare(
        "SELECT id FROM transactions WHERE reference = ? AND amount_cents = ? AND date = ? LIMIT 1",
      )
      .get(tx.reference, tx.amountCents, tx.date);
    return row ? Number(row.id) : null;
  }

  // Same amount, currency, date and merchant but no proof it's the same charge
  // (two coffees in one day are legitimate), so a human decides.
  function findProbableDuplicate(tx: NewTransaction): number | null {
    if (tx.amountCents === null || tx.date === null || tx.merchant === null) return null;
    const row = db
      .prepare(
        `SELECT id FROM transactions
         WHERE amount_cents = ? AND currency IS ? AND date = ? AND lower(merchant) = lower(?)
         LIMIT 1`,
      )
      .get(tx.amountCents, tx.currency, tx.date, tx.merchant);
    return row ? Number(row.id) : null;
  }

  function save(tx: NewTransaction): SaveOutcome {
    const existingId = findByEmail(tx.sourceEmailId);
    if (existingId !== null) return { kind: "duplicate_email", existingId };

    const exactDuplicateOf = findExactDuplicate(tx);
    if (exactDuplicateOf !== null) {
      ignoreEmail(tx.sourceEmailId, `exact duplicate of transaction #${exactDuplicateOf}`);
      return { kind: "duplicate_reference", existingId: exactDuplicateOf };
    }

    const reasons = reviewReasons(tx, findProbableDuplicate(tx));
    const result = db
      .prepare(
        `INSERT INTO transactions
           (source_email_id, date, amount_cents, currency, merchant, category, type,
            reference, confidence, status, review_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tx.sourceEmailId,
        tx.date,
        tx.amountCents,
        tx.currency,
        tx.merchant,
        tx.category,
        tx.type,
        tx.reference,
        tx.confidence,
        reasons.length > 0 ? "needs_review" : "ok",
        reasons.length > 0 ? reasons.join("; ") : null,
        timestamp(),
      );
    const saved = getTransaction(Number(result.lastInsertRowid));
    if (!saved) throw new Error("Transaction vanished right after insert");
    return { kind: "saved", transaction: saved };
  }

  function ignoreEmail(sourceEmailId: string, reason: string): void {
    db.prepare(
      "INSERT OR IGNORE INTO ignored_emails (source_email_id, reason, created_at) VALUES (?, ?, ?)",
    ).run(sourceEmailId, reason, timestamp());
  }

  /** Which of these email ids were already saved or ignored. */
  function processedEmailIds(ids: string[]): Set<string> {
    if (ids.length === 0) return new Set();
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT source_email_id AS id FROM transactions WHERE source_email_id IN (${placeholders})
         UNION
         SELECT source_email_id AS id FROM ignored_emails WHERE source_email_id IN (${placeholders})`,
      )
      .all(...ids, ...ids);
    return new Set(rows.map((row) => String(row.id)));
  }

  function list(filter: TransactionFilter, limit: number): Transaction[] {
    const { where, params } = buildWhere(filter);
    return db
      .prepare(`SELECT * FROM transactions ${where} ORDER BY date DESC, id DESC LIMIT ?`)
      .all(...params, limit)
      .map(toTransaction);
  }

  function aggregate(
    filter: TransactionFilter,
    groupBy: GroupBy,
    orderBy: "net" | "count",
    limit: number,
  ): AggregateRow[] {
    const { where, params } = buildWhere(filter);
    // groupBy comes from a closed enum, so interpolating the mapped expression is safe.
    const groupExpr = GROUP_EXPRESSIONS[groupBy];
    const order = orderBy === "net" ? "net_cents DESC" : "n DESC";
    return db
      .prepare(
        `SELECT ${groupExpr} AS grp, currency,
                COALESCE(SUM(CASE type WHEN 'purchase' THEN amount_cents
                                       WHEN 'refund'   THEN -amount_cents
                                       ELSE 0 END), 0) AS net_cents,
                COUNT(*) AS n,
                SUM(status = 'needs_review') AS review_n
         FROM transactions ${where}
         GROUP BY grp, currency
         ORDER BY ${order}, grp
         LIMIT ?`,
      )
      .all(...params, limit)
      .map((row) => ({
        group: String(row.grp),
        currency: row.currency === null ? null : (String(row.currency) as Currency),
        netCents: Number(row.net_cents),
        count: Number(row.n),
        needsReviewCount: Number(row.review_n),
      }));
  }

  function listNeedsReview(): Transaction[] {
    return db
      .prepare("SELECT * FROM transactions WHERE status = 'needs_review' ORDER BY date, id")
      .all()
      .map(toTransaction);
  }

  function update(
    id: number,
    changes: TransactionChanges,
  ): { before: Transaction; after: Transaction } | null {
    const before = getTransaction(id);
    if (!before) return null;
    const next = { ...before, ...changes };
    // Marking a transaction ok means a human resolved whatever flagged it.
    const reviewReason = next.status === "ok" ? null : before.reviewReason;
    db.prepare(
      "UPDATE transactions SET category = ?, merchant = ?, status = ?, review_reason = ? WHERE id = ?",
    ).run(next.category, next.merchant, next.status, reviewReason, id);
    const after = getTransaction(id);
    if (!after) throw new Error(`Transaction #${id} vanished during update`);
    return { before, after };
  }

  function getSyncState(key: string): string | null {
    const row = db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key);
    return row ? String(row.value) : null;
  }

  function setSyncState(key: string, value: string): void {
    db.prepare(
      "INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }

  return {
    save,
    ignoreEmail,
    processedEmailIds,
    getTransaction,
    list,
    aggregate,
    listNeedsReview,
    update,
    getSyncState,
    setSyncState,
  };
}

export type Ledger = ReturnType<typeof createLedger>;

const GROUP_EXPRESSIONS: Record<GroupBy, string> = {
  category: "COALESCE(category, '(uncategorized)')",
  merchant: "COALESCE(merchant, '(unknown merchant)')",
  month: "COALESCE(substr(date, 1, 7), '(unknown date)')",
  none: "'all'",
};

function buildWhere(filter: TransactionFilter): { where: string; params: SQLInputValue[] } {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  const add = (clause: string, value: SQLInputValue) => {
    clauses.push(clause);
    params.push(value);
  };

  if (filter.dateFrom) add("date >= ?", filter.dateFrom);
  if (filter.dateTo) add("date <= ?", filter.dateTo);
  if (filter.category) add("category = ?", filter.category);
  if (filter.currency) add("currency = ?", filter.currency);
  if (filter.type) add("type = ?", filter.type);
  if (filter.status) add("status = ?", filter.status);
  if (filter.merchant) {
    // Escape LIKE wildcards so a merchant named "100%" matches literally.
    const escaped = filter.merchant.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
    add("lower(merchant) LIKE ? ESCAPE '\\'", `%${escaped}%`);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

function toTransaction(row: Record<string, unknown>): Transaction {
  const nullableString = (value: unknown) => (value === null ? null : String(value));
  return {
    id: Number(row.id),
    sourceEmailId: String(row.source_email_id),
    date: nullableString(row.date),
    amountCents: row.amount_cents === null ? null : Number(row.amount_cents),
    currency: nullableString(row.currency) as Currency | null,
    merchant: nullableString(row.merchant),
    category: nullableString(row.category) as Category | null,
    type: String(row.type) as TxType,
    reference: nullableString(row.reference),
    confidence: Number(row.confidence),
    status: String(row.status) as TxStatus,
    reviewReason: nullableString(row.review_reason),
    createdAt: String(row.created_at),
  };
}
