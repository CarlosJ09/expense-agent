import { randomUUID } from "node:crypto";
import type { AgentResult } from "../agent/loop.ts";
import type { App } from "../app.ts";
import type { Human } from "../human/Human.ts";
import type { TelegramApi, Update } from "./api.ts";

/** What the bot needs from the app (kept narrow so tests can fake it). */
export type BotApp = Pick<App, "ask" | "sync" | "review">;

interface Session {
  busy: boolean;
  /** Set while the agent waits for a typed answer to ask_user. */
  pendingAnswer: ((text: string) => void) | null;
  /** Set while the agent waits for an approve/deny tap. */
  pendingApproval: { id: string; resolve: (approved: boolean) => void } | null;
}

export interface BotOptions {
  /** Telegram user ids allowed to talk to the bot. Everyone else is ignored. */
  allowedUserIds: Set<number>;
  /** How long to wait for a human reply before giving up. */
  replyTimeoutMs?: number;
  log?: (message: string) => void;
}

const HELP = `Hola 👋 Soy su asistente de gastos.
• Pregúntenme lo que quieran: "¿Cuánto gastamos en comida este mes?"
• /sync: leer los correos nuevos del banco
• /review: revisar transacciones marcadas`;

/**
 * Routes Telegram messages to agent runs. Each chat gets its own session, so
 * the agent's questions and approval requests go to whoever started the run.
 */
export class TelegramBot {
  private readonly sessions = new Map<number, Session>();
  private readonly replyTimeoutMs: number;
  private readonly log: (message: string) => void;

  constructor(
    private readonly api: TelegramApi,
    private readonly app: BotApp,
    private readonly opts: BotOptions,
  ) {
    this.replyTimeoutMs = opts.replyTimeoutMs ?? 10 * 60_000;
    this.log = opts.log ?? ((message) => console.error(message));
  }

  /** Long-polls Telegram until the signal aborts. */
  async run(signal: AbortSignal): Promise<void> {
    let offset = 0;
    while (!signal.aborted) {
      let updates: Update[];
      try {
        updates = await this.api.getUpdates(offset, 30);
      } catch (err) {
        this.log(`getUpdates failed: ${err instanceof Error ? err.message : err}`);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        continue;
      }
      for (const update of updates) {
        offset = update.update_id + 1;
        // Not awaited: a long agent run must not block answers to its own questions.
        void this.handle(update).catch((err) => this.log(`update failed: ${err}`));
      }
    }
  }

  async handle(update: Update): Promise<void> {
    if (update.callback_query) return this.handleCallback(update.callback_query);

    const message = update.message;
    if (!message?.text || !message.from) return;
    if (!this.opts.allowedUserIds.has(message.from.id)) {
      // Logged so the owner can find their id when setting the bot up.
      this.log(`Ignored message from unauthorized user ${message.from.id}`);
      return;
    }

    const chatId = message.chat.id;
    const session = this.session(chatId);
    const text = message.text.trim();

    if (session.pendingAnswer) return session.pendingAnswer(text);
    if (session.busy) {
      return this.api.sendMessage(chatId, "Un momento, sigo trabajando en lo anterior ⏳");
    }

    const human = this.humanFor(chatId);
    if (text === "/start" || text === "/help") return this.api.sendMessage(chatId, HELP);
    if (text === "/sync") return this.runFor(chatId, () => this.app.sync({ human }));
    if (text === "/review") return this.runFor(chatId, () => this.app.review({ human }));
    return this.runFor(chatId, () => this.app.ask(text, { human }));
  }

  private async handleCallback(query: NonNullable<Update["callback_query"]>): Promise<void> {
    if (!this.opts.allowedUserIds.has(query.from.id)) return;
    const chatId = query.message?.chat.id;
    const [verdict, id] = (query.data ?? "").split(":");
    const pending = chatId === undefined ? null : this.session(chatId).pendingApproval;
    if (!pending || pending.id !== id) {
      return this.api.answerCallback(query.id, "Esta solicitud ya expiró.");
    }
    const approved = verdict === "approve";
    pending.resolve(approved);
    await this.api.answerCallback(query.id, approved ? "Aprobado ✅" : "Rechazado ❌");
  }

  private async runFor(chatId: number, start: () => Promise<AgentResult>): Promise<void> {
    const session = this.session(chatId);
    session.busy = true;
    try {
      await this.api.sendTyping(chatId);
      const result = await start();
      await this.api.sendMessage(chatId, result.answer || "(sin respuesta)");
      if (result.stopReason !== "done") {
        await this.api.sendMessage(chatId, `⚠️ Me detuve antes de terminar (${result.stopReason}).`);
      }
    } catch (err) {
      this.log(`run failed in chat ${chatId}: ${err instanceof Error ? err.stack : err}`);
      await this.api.sendMessage(chatId, "Ocurrió un error. Intenta de nuevo más tarde.");
    } finally {
      session.busy = false;
      session.pendingAnswer = null;
      session.pendingApproval = null;
    }
  }

  /** The agent's questions and approvals for this chat become Telegram messages. */
  private humanFor(chatId: number): Human {
    const session = this.session(chatId);
    return {
      ask: (question) =>
        this.waitFor<string>(
          (resolve) => {
            session.pendingAnswer = resolve;
          },
          () => {
            session.pendingAnswer = null;
          },
          "The user did not answer in time. Continue without that information.",
          () => this.api.sendMessage(chatId, `❓ ${question}`),
        ),
      confirm: (prompt) => {
        const id = randomUUID().slice(0, 8);
        return this.waitFor<boolean>(
          (resolve) => {
            session.pendingApproval = { id, resolve };
          },
          () => {
            session.pendingApproval = null;
          },
          false, // No answer means no.
          () =>
            this.api.sendMessage(chatId, `🔐 ¿Apruebas este cambio?\n${prompt}`, [
              { text: "✅ Aprobar", data: `approve:${id}` },
              { text: "❌ Rechazar", data: `deny:${id}` },
            ]),
        );
      },
    };
  }

  /** Registers a resolver, sends the prompt, and falls back to `onTimeout` if nobody replies. */
  private waitFor<T>(
    register: (resolve: (value: T) => void) => void,
    clear: () => void,
    onTimeout: T,
    send: () => Promise<void>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => finish(onTimeout), this.replyTimeoutMs);
      const finish = (value: T) => {
        clearTimeout(timer);
        clear();
        resolve(value);
      };
      register(finish);
      send().catch((err) => {
        clearTimeout(timer);
        clear();
        reject(err);
      });
    });
  }

  private session(chatId: number): Session {
    let session = this.sessions.get(chatId);
    if (!session) {
      session = { busy: false, pendingAnswer: null, pendingApproval: null };
      this.sessions.set(chatId, session);
    }
    return session;
  }
}
