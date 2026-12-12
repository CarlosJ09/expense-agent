// Pure scoring helpers for the evals. Kept separate from the runner so they can be unit-tested.

export const SCORED_FIELDS = ["date", "amount", "currency", "merchant", "type"] as const;
export type ScoredField = (typeof SCORED_FIELDS)[number];

export interface ExpectedTx {
  date: string;
  amount: number;
  currency: "DOP" | "USD";
  merchant: string | null;
  type: "purchase" | "refund" | "other";
  category: string | null;
  status: "ok" | "needs_review";
}

export interface ActualTx {
  date: string | null;
  amount: number | null;
  currency: string | null;
  merchant: string | null;
  type: string;
  category: string | null;
  status: string;
}

export interface Tally {
  correct: number;
  total: number;
}

/** Lowercase, no accents, alphanumerics only: "Cafetería El-Grano" -> "cafeteriaelgrano". */
export function normalizeMerchant(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Lenient on formatting ("STREAMFLIX.COM" vs "Streamflix"), strict on null vs. a value. */
export function merchantMatches(expected: string | null, actual: string | null): boolean {
  if (expected === null || actual === null) return expected === actual;
  const a = normalizeMerchant(expected);
  const b = normalizeMerchant(actual);
  return a.length > 0 && b.length > 0 && (a.includes(b) || b.includes(a));
}

export function fieldMatches(field: ScoredField, expected: ExpectedTx, actual: ActualTx): boolean {
  switch (field) {
    case "amount":
      return actual.amount !== null && Math.abs(actual.amount - expected.amount) < 0.005;
    case "merchant":
      return merchantMatches(expected.merchant, actual.merchant);
    default:
      return actual[field] === expected[field];
  }
}

/**
 * Every number written in a text, read both as 1,234.56 and as 1.234,56
 * (Spanish answers may use either), so "RD$3.535,00" and "3,535" both yield 3535.
 */
export function extractNumbers(text: string): number[] {
  const tokens = text.match(/\d[\d.,]*/g) ?? [];
  return tokens.flatMap((raw) => {
    const token = raw.replace(/[.,]+$/, "");
    const asEnglish = Number(token.replace(/,/g, ""));
    const asSpanish = Number(token.replace(/\./g, "").replace(",", "."));
    return [asEnglish, asSpanish].filter((n) => Number.isFinite(n));
  });
}

export function containsNumber(text: string, expected: number): boolean {
  return extractNumbers(text).some((n) => Math.abs(n - expected) < 0.005);
}

export function tallyPercent({ correct, total }: Tally): string {
  return total === 0 ? "n/a" : `${((correct / total) * 100).toFixed(0)}%`;
}
