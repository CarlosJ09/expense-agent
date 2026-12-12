import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Email, EmailSource } from "./EmailSource.ts";

const FixtureSchema = z.object({
  id: z.string().min(1),
  from: z.string(),
  subject: z.string(),
  date: z.iso.datetime({ offset: true }),
  body: z.string(),
});

/** Reads synthetic emails from *.json files. Used for development and evals. */
export class FixtureEmailSource implements EmailSource {
  private readonly emails: Email[];

  constructor(dir: string) {
    this.emails = readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => {
        const parsed = FixtureSchema.safeParse(JSON.parse(readFileSync(join(dir, file), "utf8")));
        if (!parsed.success) {
          throw new Error(`Invalid fixture ${file}:\n${z.prettifyError(parsed.error)}`);
        }
        return parsed.data;
      })
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  }

  async search({ since, limit }: { since: string; limit: number }) {
    // Compare in UTC: `since` is a calendar day, so start at its first instant.
    const sinceMs = Date.parse(`${since}T00:00:00Z`);
    return this.emails
      .filter((email) => Date.parse(email.date) >= sinceMs)
      .slice(0, limit)
      .map(({ body: _body, ...summary }) => summary);
  }

  async get(id: string) {
    return this.emails.find((email) => email.id === id) ?? null;
  }
}
