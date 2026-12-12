// Domain vocabulary and business rules, kept free of I/O so they are trivial to test.

export const CATEGORIES = [
  "Comida",
  "Supermercado",
  "Transporte",
  "Combustible",
  "Servicios",
  "Salud",
  "Entretenimiento",
  "Compras",
  "Suscripciones",
  "Otros",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CURRENCIES = ["DOP", "USD"] as const;
export type Currency = (typeof CURRENCIES)[number];

export const TX_TYPES = ["purchase", "refund", "other"] as const;
export type TxType = (typeof TX_TYPES)[number];

export const TX_STATUSES = ["ok", "needs_review"] as const;
export type TxStatus = (typeof TX_STATUSES)[number];

/** Below this model-reported confidence a transaction is flagged for a human. */
export const REVIEW_CONFIDENCE_THRESHOLD = 0.7;

export interface Transaction {
  id: number;
  sourceEmailId: string;
  date: string | null;
  amountCents: number | null;
  currency: Currency | null;
  merchant: string | null;
  category: Category | null;
  type: TxType;
  reference: string | null;
  confidence: number;
  status: TxStatus;
  reviewReason: string | null;
  createdAt: string;
}

export type NewTransaction = Omit<Transaction, "id" | "status" | "reviewReason" | "createdAt">;

/**
 * Decides whether a new transaction can be trusted as-is. This lives in code,
 * not in the prompt: the model reports what it saw, but the rules for what
 * needs a human are ours and must not depend on the model following them.
 */
export function reviewReasons(tx: NewTransaction, probableDuplicateOf: number | null): string[] {
  const reasons: string[] = [];
  const missing = (["date", "amountCents", "currency", "merchant"] as const).filter(
    (field) => tx[field] === null,
  );
  if (missing.length > 0) reasons.push(`missing ${missing.join(", ")}`);
  if (tx.confidence < REVIEW_CONFIDENCE_THRESHOLD) {
    reasons.push(`low confidence (${tx.confidence})`);
  }
  if (probableDuplicateOf !== null) {
    reasons.push(`probable duplicate of transaction #${probableDuplicateOf}`);
  }
  return reasons;
}

// Money is stored as integer cents: floats can't represent most decimal amounts
// exactly, and the errors compound when summing.
export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export function fromCents(cents: number): number {
  return cents / 100;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date in YYYY-MM-DD form (rejects 2026-02-30). */
export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

/** The calendar date (YYYY-MM-DD) of `date` as seen in `timezone`. */
export function isoDateIn(date: Date, timezone: string): string {
  // en-CA formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(date);
}

export function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
