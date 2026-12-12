import { describe, expect, it, vi } from "vitest";
import type { AgentResult } from "../agent/loop.ts";
import type { RunOptions } from "../app.ts";
import type { Button, TelegramApi, Update } from "./api.ts";
import { type BotApp, TelegramBot } from "./bot.ts";

const ALLOWED = 111;
const STRANGER = 999;
const CHAT = 111;

function result(answer: string, stopReason: AgentResult["stopReason"] = "done") {
  return {
    answer,
    stopReason,
    steps: 1,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    traceFile: null,
    since: "2026-11-01",
  };
}

function fakeApi() {
  const sent: { chatId: number; text: string; buttons?: Button[] }[] = [];
  const callbacks: string[] = [];
  const api: TelegramApi = {
    getUpdates: vi.fn(async () => []),
    async sendMessage(chatId, text, buttons) {
      sent.push({ chatId, text, ...(buttons ? { buttons } : {}) });
    },
    async answerCallback(_id, text) {
      callbacks.push(text);
    },
    sendTyping: vi.fn(async () => {}),
  };
  return { api, sent, callbacks };
}

let updateId = 0;
const text = (body: string, from = ALLOWED): Update => ({
  update_id: ++updateId,
  message: { chat: { id: CHAT }, from: { id: from }, text: body },
});
const tap = (data: string, from = ALLOWED): Update => ({
  update_id: ++updateId,
  callback_query: {
    id: `cb${updateId}`,
    from: { id: from },
    data,
    message: { chat: { id: CHAT } },
  },
});

function setup(app: Partial<BotApp>, replyTimeoutMs = 1_000) {
  const { api, sent, callbacks } = fakeApi();
  const fullApp: BotApp = {
    ask: vi.fn(async () => result("default answer")),
    sync: vi.fn(async () => result("synced")),
    review: vi.fn(async () => result("reviewed")),
    ...app,
  };
  const log = vi.fn();
  const bot = new TelegramBot(api, fullApp, {
    allowedUserIds: new Set([ALLOWED]),
    replyTimeoutMs,
    log,
  });
  return { bot, sent, callbacks, app: fullApp, log };
}

describe("TelegramBot", () => {
  it("ignores users who are not on the allow-list", async () => {
    const { bot, sent, app, log } = setup({});

    await bot.handle(text("¿Cuánto gastamos?", STRANGER));

    expect(app.ask).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("999"));
  });

  it("answers free text with an ask run and replies with the answer", async () => {
    const { bot, sent, app } = setup({ ask: vi.fn(async () => result("RD$3,535.00")) });

    await bot.handle(text("¿Cuánto gastamos en comida?"));

    expect(app.ask).toHaveBeenCalledWith("¿Cuánto gastamos en comida?", expect.anything());
    expect(sent.map((m) => m.text)).toEqual(["RD$3,535.00"]);
  });

  it("routes commands", async () => {
    const { bot, app, sent } = setup({});

    await bot.handle(text("/sync"));
    await bot.handle(text("/review"));
    await bot.handle(text("/help"));

    expect(app.sync).toHaveBeenCalledOnce();
    expect(app.review).toHaveBeenCalledOnce();
    expect(sent.at(-1)?.text).toMatch(/\/review/);
  });

  it("relays ask_user questions and feeds the next message back as the answer", async () => {
    const ask = vi.fn(async (_q: string, opts: RunOptions = {}) => {
      const answer = await opts.human?.ask("¿Comida o Supermercado?");
      return result(`You said ${answer}`);
    });
    const { bot, sent } = setup({ ask });

    const run = bot.handle(text("Recategoriza el colmado"));
    await vi.waitFor(() => expect(sent.at(-1)?.text).toBe("❓ ¿Comida o Supermercado?"));
    await bot.handle(text("Supermercado"));
    await run;

    expect(sent.at(-1)?.text).toBe("You said Supermercado");
  });

  it.each([
    ["approve", true, "Aprobado ✅"],
    ["deny", false, "Rechazado ❌"],
  ])("turns approvals into buttons (%s)", async (verdict, approved, ack) => {
    const ask = vi.fn(async (_q: string, opts: RunOptions = {}) => {
      const ok = await opts.human?.confirm("Update #1: category → Otros");
      return result(ok ? "changed" : "not changed");
    });
    const { bot, sent, callbacks } = setup({ ask });

    const run = bot.handle(text("Cambia #1 a Otros"));
    await vi.waitFor(() => expect(sent.at(-1)?.buttons).toHaveLength(2));
    const id = sent.at(-1)?.buttons?.[0]?.data.split(":")[1];
    await bot.handle(tap(`${verdict}:${id}`));
    await run;

    expect(callbacks).toEqual([ack]);
    expect(sent.at(-1)?.text).toBe(approved ? "changed" : "not changed");
  });

  it("ignores approval taps from strangers and stale buttons", async () => {
    const confirm = vi.fn();
    const ask = vi.fn(async (_q: string, opts: RunOptions = {}) => {
      confirm(await opts.human?.confirm("change"));
      return result("done");
    });
    const { bot, sent, callbacks } = setup({ ask }, 50);

    const run = bot.handle(text("x"));
    await vi.waitFor(() => expect(sent.at(-1)?.buttons).toBeDefined());
    await bot.handle(tap("approve:wrong-id"));
    await bot.handle(tap(String(sent.at(-1)?.buttons?.[0]?.data), STRANGER));
    await run;

    expect(callbacks).toEqual(["Esta solicitud ya expiró."]);
    // Nobody valid answered before the timeout: treated as a denial.
    expect(confirm).toHaveBeenCalledWith(false);
  });

  it("tells the user to wait while a run is in progress", async () => {
    let finish: () => void = () => {};
    const ask = vi.fn(
      () =>
        new Promise<ReturnType<typeof result>>((resolve) => (finish = () => resolve(result("ok")))),
    );
    const { bot, sent } = setup({ ask });

    const run = bot.handle(text("first"));
    await bot.handle(text("second"));
    finish();
    await run;

    expect(ask).toHaveBeenCalledOnce();
    expect(sent.map((m) => m.text)).toEqual([
      "Un momento, sigo trabajando en lo anterior ⏳",
      "ok",
    ]);
  });

  it("reports failures without leaking details and frees the chat", async () => {
    const { bot, sent, app } = setup({
      ask: vi
        .fn<BotApp["ask"]>()
        .mockRejectedValueOnce(new Error("secret stack"))
        .mockResolvedValueOnce(result("recovered")),
    });

    await bot.handle(text("a"));
    await bot.handle(text("b"));

    expect(sent.map((m) => m.text)).toEqual([
      "Ocurrió un error. Intenta de nuevo más tarde.",
      "recovered",
    ]);
    expect(app.ask).toHaveBeenCalledTimes(2);
  });
});
