import { z } from "zod";

// Just the slice of the Telegram Bot API the bot uses, over plain fetch.

const User = z.object({ id: z.number(), first_name: z.string().optional() });
const Chat = z.object({ id: z.number() });

export const Update = z.object({
  update_id: z.number(),
  message: z.object({ chat: Chat, from: User.optional(), text: z.string().optional() }).optional(),
  callback_query: z
    .object({
      id: z.string(),
      from: User,
      data: z.string().optional(),
      message: z.object({ chat: Chat }).optional(),
    })
    .optional(),
});
export type Update = z.infer<typeof Update>;

export interface Button {
  text: string;
  data: string;
}

export interface TelegramApi {
  getUpdates(offset: number, timeoutSec: number): Promise<Update[]>;
  sendMessage(chatId: number, text: string, buttons?: Button[]): Promise<void>;
  answerCallback(callbackId: string, text: string): Promise<void>;
  sendTyping(chatId: number): Promise<void>;
}

/** Telegram rejects messages over 4096 characters. */
const MAX_MESSAGE = 4000;

export function createTelegramApi(token: string, fetchFn: typeof fetch = fetch): TelegramApi {
  async function call(method: string, payload: object, timeoutMs = 15_000): Promise<unknown> {
    const response = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await response.json()) as { ok: boolean; result?: unknown; description?: string };
    // Never include the URL in errors: it contains the bot token.
    if (!body.ok)
      throw new Error(`Telegram ${method} failed: ${body.description ?? response.status}`);
    return body.result;
  }

  return {
    async getUpdates(offset, timeoutSec) {
      // Long polling: Telegram holds the request open until there is an update.
      const result = await call(
        "getUpdates",
        { offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query"] },
        (timeoutSec + 10) * 1000,
      );
      return z.array(Update).parse(result);
    },
    async sendMessage(chatId, text, buttons) {
      const chunks = text.match(new RegExp(`[\\s\\S]{1,${MAX_MESSAGE}}`, "g")) ?? [""];
      for (const [index, chunk] of chunks.entries()) {
        const isLast = index === chunks.length - 1;
        await call("sendMessage", {
          chat_id: chatId,
          text: chunk,
          // Buttons go on the last chunk, next to the question they answer.
          ...(buttons && isLast
            ? {
                reply_markup: {
                  inline_keyboard: [buttons.map((b) => ({ text: b.text, callback_data: b.data }))],
                },
              }
            : {}),
        });
      }
    },
    async answerCallback(callbackId, text) {
      await call("answerCallbackQuery", { callback_query_id: callbackId, text });
    },
    async sendTyping(chatId) {
      await call("sendChatAction", { chat_id: chatId, action: "typing" });
    },
  };
}
