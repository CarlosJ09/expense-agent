import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { extractBody, GmailEmailSource } from "./GmailEmailSource.ts";
import { GmailTokenProvider } from "./gmailAuth.ts";
import { htmlToText } from "./htmlToText.ts";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

function gmailMessage(id: string, internalDate: string, body: object) {
  return {
    id,
    internalDate,
    payload: {
      headers: [
        { name: "From", value: "Banco <alertas@banco.example>" },
        { name: "Subject", value: `Consumo ${id}` },
      ],
      ...body,
    },
  };
}

function fakeFetch(routes: Record<string, unknown>) {
  return vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    const match = Object.entries(routes).find(([path]) => url.includes(path));
    if (!match) return new Response("not found", { status: 404 });
    return Response.json(match[1]);
  });
}

describe("GmailEmailSource", () => {
  const messages = {
    "/messages/new": gmailMessage("new", "1764604800000", {
      mimeType: "text/plain",
      body: { data: b64("Consumo RD$500") },
    }),
    "/messages/old": gmailMessage("old", "1762012800000", {
      mimeType: "text/plain",
      body: { data: b64("Consumo RD$100") },
    }),
  };

  it("only searches the configured senders and returns emails oldest first", async () => {
    const fetchFn = fakeFetch({
      "/messages?": { messages: [{ id: "new" }, { id: "old" }] },
      ...messages,
    });
    const source = new GmailEmailSource({
      senders: ["alertas@banco.example", "tarjetas@otro.example"],
      accessToken: async () => "token",
      fetchFn,
    });

    const result = await source.search({ since: "2025-11-01", limit: 10 });

    expect(result.map((e) => e.id)).toEqual(["old", "new"]);
    expect(result[0]).toMatchObject({ subject: "Consumo old", date: "2025-11-01T16:00:00.000Z" });
    const listUrl = new URL(String(fetchFn.mock.calls[0]?.[0]));
    expect(listUrl.searchParams.get("q")).toBe(
      "from:(alertas@banco.example OR tarjetas@otro.example) after:1761955200",
    );
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: "Bearer token" },
    });
  });

  it("caches emails so a sync doesn't refetch them", async () => {
    const fetchFn = fakeFetch(messages);
    const source = new GmailEmailSource({ senders: ["a"], accessToken: async () => "t", fetchFn });

    await source.get("old");
    await source.get("old");

    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("returns null for unknown ids", async () => {
    const source = new GmailEmailSource({
      senders: ["a"],
      accessToken: async () => "t",
      fetchFn: fakeFetch({}),
    });
    expect(await source.get("missing")).toBeNull();
  });

  it("refuses to run without a sender filter", () => {
    expect(() => new GmailEmailSource({ senders: [], accessToken: async () => "t" })).toThrow();
  });
});

describe("extractBody", () => {
  it("prefers text/plain inside nested multipart messages", () => {
    const body = extractBody({
      mimeType: "multipart/mixed",
      parts: [
        {
          mimeType: "multipart/alternative",
          parts: [
            { mimeType: "text/html", body: { data: b64("<p>HTML</p>") } },
            { mimeType: "text/plain", body: { data: b64("Plain ñ") } },
          ],
        },
      ],
    });
    expect(body).toBe("Plain ñ");
  });

  it("falls back to flattened HTML", () => {
    expect(extractBody({ mimeType: "text/html", body: { data: b64("<b>Monto:</b> RD$1") } })).toBe(
      "Monto: RD$1",
    );
  });
});

describe("htmlToText", () => {
  it("turns an alert table into label/value lines and decodes entities", () => {
    const html = `<html><head><style>td{color:red}</style></head><body>
      <table><tr><td>Comercio:</td><td>Cafeter&iacute;a &amp; M&aacute;s</td></tr>
      <tr><td>Monto:</td><td>RD$&nbsp;1,250.00</td></tr></table>
      <p>Gracias<br>Banco</p><!-- tracking --></body></html>`;

    expect(htmlToText(html)).toBe(
      "Comercio: Cafetería & Más\nMonto: RD$ 1,250.00\n\nGracias\nBanco",
    );
  });

  it("decodes numeric entities", () => {
    expect(htmlToText("&#191;S&#xED;?")).toBe("¿Sí?");
  });
});

describe("GmailTokenProvider", () => {
  it("refreshes the access token once and reuses it until it expires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gmail-"));
    const tokenPath = join(dir, "token.json");
    writeFileSync(tokenPath, JSON.stringify({ refresh_token: "refresh" }));
    const fetchFn = vi.fn(async () =>
      Response.json({ access_token: "access-1", expires_in: 3600 }),
    );
    const provider = new GmailTokenProvider(
      { clientId: "id", clientSecret: "s" },
      tokenPath,
      fetchFn,
    );

    expect(await provider.accessToken()).toBe("access-1");
    expect(await provider.accessToken()).toBe("access-1");
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("explains how to authorize when no token is stored", async () => {
    const provider = new GmailTokenProvider({ clientId: "id", clientSecret: "s" }, "/nonexistent");
    await expect(provider.accessToken()).rejects.toThrow(/pnpm agent gmail-auth/);
  });
});

describe("real-data guard", () => {
  const base = {
    LLM_BASE_URL: "https://example.com",
    LLM_API_KEY: "k",
    LLM_MODEL: "m",
    EMAIL_SOURCE: "gmail",
    GMAIL_CLIENT_ID: "id",
    GMAIL_CLIENT_SECRET: "secret",
    GMAIL_SENDERS: "alertas@banco.example, tarjetas@otro.example",
  };

  it("refuses Gmail until real data is explicitly allowed", () => {
    expect(() => loadConfig(base)).toThrow(/Refusing to send real emails/);
  });

  it("parses Gmail settings once allowed", () => {
    expect(loadConfig({ ...base, ALLOW_REAL_DATA: "true" }).gmail).toMatchObject({
      senders: ["alertas@banco.example", "tarjetas@otro.example"],
    });
  });
});
