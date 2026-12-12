import type { DatabaseSync } from "node:sqlite";
import type { AgentEvent, AgentResult } from "./agent/loop.ts";
import { runAgent } from "./agent/loop.ts";
import { buildSystemPrompt, tasks } from "./agent/systemPrompt.ts";
import type { Config } from "./config.ts";
import { createLedger } from "./db/ledger.ts";
import { addDays, isoDateIn } from "./domain.ts";
import type { Human } from "./human/Human.ts";
import type { LlmClient } from "./llm/client.ts";
import type { EmailSource } from "./sources/EmailSource.ts";
import { createEmailTools } from "./tools/emails.ts";
import { createRegistry, type Tool } from "./tools/registry.ts";
import {
  createListNeedsReviewTool,
  createQueryTransactionsTool,
  createSaveTransactionTool,
  createUpdateTransactionTool,
} from "./tools/transactions.ts";
import { createAskUserTool } from "./tools/user.ts";
import { createTraceWriter } from "./tracing/trace.ts";

export const LAST_SYNCED_KEY = "last_synced_at";

export interface AppDeps {
  config: Config;
  llm: LlmClient;
  db: DatabaseSync;
  source: EmailSource;
  human: Human;
  now?: () => Date;
  onEvent?: (event: AgentEvent) => void;
}

/**
 * Wires everything together and exposes the three things the agent does.
 * The CLI, the Telegram bot and the evals are all thin layers over this.
 */
export interface RunOptions {
  /** Who answers ask_user and approvals for this run. Defaults to AppDeps.human. */
  human?: Human;
}

export function createApp(deps: AppDeps) {
  const { config } = deps;
  const now = deps.now ?? (() => new Date());
  const ledger = createLedger(deps.db, now);
  const today = () => isoDateIn(now(), config.timezone);

  const { searchEmails, getEmail, ignoreEmail } = createEmailTools(deps.source, ledger);
  const saveTransaction = createSaveTransactionTool(ledger, deps.source);
  const queryTransactions = createQueryTransactionsTool(ledger);
  const listNeedsReview = createListNeedsReviewTool(ledger);
  const updateTransaction = createUpdateTransactionTool(ledger);

  // Least privilege: each command only gets the tools it needs. Sync reads
  // untrusted emails, so it gets no tool that can change existing data at all;
  // even a successful prompt injection has nothing dangerous to call.
  // ask_user is built per run because each chat has its own human on the other end.
  const toolsets = {
    sync: (): Tool[] => [searchEmails, getEmail, saveTransaction, ignoreEmail],
    ask: (human: Human): Tool[] => [
      queryTransactions,
      listNeedsReview,
      updateTransaction,
      createAskUserTool(human),
    ],
    review: (human: Human): Tool[] => [
      listNeedsReview,
      queryTransactions,
      getEmail,
      updateTransaction,
      createAskUserTool(human),
    ],
  };

  function run(label: keyof typeof toolsets, task: string, maxSteps: number, human: Human) {
    return runAgent(task, {
      llm: deps.llm,
      tools: createRegistry(toolsets[label](human)),
      systemPrompt: buildSystemPrompt({ today: today(), timezone: config.timezone }),
      maxSteps,
      tokenBudget: config.tokenBudget,
      prices: config.prices,
      approve: (request) => human.confirm(request.summary),
      trace: createTraceWriter(config.tracesDir, label, now),
      ...(deps.onEvent ? { onEvent: deps.onEvent } : {}),
    });
  }

  return {
    ledger,

    /** Reads new alert emails into the ledger. */
    async sync(
      opts: RunOptions & { since?: string } = {},
    ): Promise<AgentResult & { since: string }> {
      const startedOn = today();
      const since =
        opts.since ??
        ledger.getSyncState(LAST_SYNCED_KEY) ??
        addDays(startedOn, -config.syncLookbackDays);
      const human = opts.human ?? deps.human;
      const result = await run("sync", tasks.sync(since), config.syncMaxSteps, human);
      // Only move the cursor after a complete run, so an interrupted sync retries
      // the same window. Re-reading is cheap: processed emails are filtered out.
      if (result.stopReason === "done") ledger.setSyncState(LAST_SYNCED_KEY, startedOn);
      return { ...result, since };
    },

    /** Answers a free-form question about spending. */
    ask(question: string, opts: RunOptions = {}): Promise<AgentResult> {
      return run("ask", question, config.maxSteps, opts.human ?? deps.human);
    },

    /** Walks the user through flagged transactions. */
    review(opts: RunOptions = {}): Promise<AgentResult> {
      return run("review", tasks.review(), config.maxSteps, opts.human ?? deps.human);
    },
  };
}

export type App = ReturnType<typeof createApp>;
