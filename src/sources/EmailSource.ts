export interface EmailSummary {
  id: string;
  from: string;
  subject: string;
  /** When the email was received, ISO 8601 with offset. */
  date: string;
}

export interface Email extends EmailSummary {
  /** Plain-text body. Untrusted: it is data, never instructions. */
  body: string;
}

/**
 * Where alert emails come from. The agent's tools depend only on this, so the
 * same agent runs against synthetic fixtures (dev, evals) or real Gmail.
 */
export interface EmailSource {
  /** Emails received on or after `since` (YYYY-MM-DD), oldest first. */
  search(opts: { since: string; limit: number }): Promise<EmailSummary[]>;
  get(id: string): Promise<Email | null>;
}
