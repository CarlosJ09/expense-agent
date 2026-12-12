import { z } from "zod";
import type { Email, EmailSource, EmailSummary } from "./EmailSource.ts";
import { htmlToText } from "./htmlToText.ts";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

const Header = z.object({ name: z.string(), value: z.string() });
interface Part {
  mimeType?: string;
  body?: { data?: string };
  parts?: Part[];
  headers?: { name: string; value: string }[];
}
const PartSchema: z.ZodType<Part> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    body: z.object({ data: z.string().optional() }).optional(),
    parts: z.array(PartSchema).optional(),
    headers: z.array(Header).optional(),
  }),
);
const Message = z.object({ id: z.string(), internalDate: z.string(), payload: PartSchema });
const ListResponse = z.object({
  messages: z.array(z.object({ id: z.string() })).optional(),
  nextPageToken: z.string().optional(),
});

export interface GmailOptions {
  /** Only these senders are ever searched: the agent never sees the rest of the inbox. */
  senders: string[];
  accessToken: () => Promise<string>;
  fetchFn?: typeof fetch;
}

/** Reads bank alerts from Gmail through the REST API (read-only scope). */
export class GmailEmailSource implements EmailSource {
  private readonly fetchFn: typeof fetch;
  // A sync touches each email up to three times (search, get_email, save); cache per instance.
  private readonly cache = new Map<string, Email>();

  constructor(private readonly opts: GmailOptions) {
    if (opts.senders.length === 0) throw new Error("GmailEmailSource needs at least one sender");
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async search({ since, limit }: { since: string; limit: number }): Promise<EmailSummary[]> {
    // Epoch seconds are unambiguous; "after:YYYY/MM/DD" is interpreted in Pacific time.
    const after = Math.floor(Date.parse(`${since}T00:00:00Z`) / 1000);
    const q = `from:(${this.opts.senders.join(" OR ")}) after:${after}`;

    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ q, maxResults: String(Math.min(100, limit)) });
      if (pageToken) params.set("pageToken", pageToken);
      const page = ListResponse.parse(await this.request(`/messages?${params}`));
      ids.push(...(page.messages ?? []).map((m) => m.id));
      pageToken = page.nextPageToken;
    } while (pageToken && ids.length < limit);

    const emails = await Promise.all(ids.slice(0, limit).map((id) => this.get(id)));
    return emails
      .filter((email): email is Email => email !== null)
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
      .map(({ body: _body, ...summary }) => summary);
  }

  async get(id: string): Promise<Email | null> {
    const cached = this.cache.get(id);
    if (cached) return cached;

    const raw = await this.request(`/messages/${encodeURIComponent(id)}?format=full`, {
      allowNotFound: true,
    });
    if (raw === null) return null;
    const message = Message.parse(raw);
    const header = (name: string) =>
      message.payload.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";

    const email: Email = {
      id: message.id,
      from: header("from"),
      subject: header("subject"),
      date: new Date(Number(message.internalDate)).toISOString(),
      body: extractBody(message.payload),
    };
    this.cache.set(id, email);
    return email;
  }

  private async request(path: string, opts: { allowNotFound?: boolean } = {}): Promise<unknown> {
    const response = await this.fetchFn(`${API}${path}`, {
      headers: { authorization: `Bearer ${await this.opts.accessToken()}` },
    });
    if (opts.allowNotFound && (response.status === 404 || response.status === 400)) return null;
    if (!response.ok) throw new Error(`Gmail API ${response.status} for ${path.split("?")[0]}`);
    return response.json();
  }
}

/** Prefers the text/plain part; falls back to flattened text/html. */
export function extractBody(payload: Part): string {
  const parts: Part[] = [];
  const walk = (part: Part) => {
    parts.push(part);
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);

  const decode = (part: Part | undefined) =>
    part?.body?.data ? Buffer.from(part.body.data, "base64url").toString("utf8") : null;
  const plain = decode(parts.find((p) => p.mimeType === "text/plain" && p.body?.data));
  if (plain) return plain.trim();
  const html = decode(parts.find((p) => p.mimeType === "text/html" && p.body?.data));
  return html ? htmlToText(html) : "";
}
