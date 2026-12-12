import { z } from "zod";
import type { Human } from "../human/Human.ts";
import { defineTool } from "./registry.ts";

export function createAskUserTool(human: Human) {
  return defineTool({
    name: "ask_user",
    description:
      "Asks the user a clarifying question and returns their answer. Use it when a request is " +
      "ambiguous or you need a decision only the user can make. Ask one short, specific question " +
      "at a time, in the user's language.",
    inputSchema: z.object({ question: z.string().min(1) }),
    risk: "read",
    // A person may take a while to answer; the run's step limit still applies.
    timeoutMs: Number.POSITIVE_INFINITY,
    async handler({ question }) {
      return { answer: await human.ask(question) };
    },
  });
}
