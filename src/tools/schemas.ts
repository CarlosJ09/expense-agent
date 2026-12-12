import { z } from "zod";
import { fromCents, isIsoDate, type Transaction } from "../domain.ts";

// Shared building blocks for tool schemas.
//
// Portability note: providers accept different subsets of JSON Schema (Gemini
// rejects some "format" values, for example). So schemas here stick to type,
// enum, description, min/max and required; anything stricter is enforced with
// zod refinements, which validate our side without appearing in the JSON Schema.
// tools.test.ts checks this rule for every tool.

export const isoDate = z
  .string()
  .refine(isIsoDate, "must be a real calendar date in YYYY-MM-DD format");

/** How transactions are shown to the model: snake_case, amounts in major units. */
export function presentTransaction(tx: Transaction) {
  return {
    id: tx.id,
    date: tx.date,
    amount: tx.amountCents === null ? null : fromCents(tx.amountCents),
    currency: tx.currency,
    merchant: tx.merchant,
    category: tx.category,
    type: tx.type,
    status: tx.status,
    review_reason: tx.reviewReason,
    source_email_id: tx.sourceEmailId,
  };
}
