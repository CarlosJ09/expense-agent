import { createInterface } from "node:readline/promises";
import { styleText } from "node:util";
import type { Human } from "./Human.ts";

// A fresh readline per prompt: keeping one open would hold stdin and stop the
// process from exiting when the run ends.
async function prompt(text: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(text)).trim();
  } finally {
    rl.close();
  }
}

export const cliHuman: Human = {
  async ask(question) {
    return prompt(`\n${styleText("cyan", "Agent asks:")} ${question}\n> `);
  },
  async confirm(message) {
    const answer = await prompt(
      `\n${styleText("yellow", "Approval needed:")} ${message}\nAllow? [y/N] `,
    );
    return /^(y|yes|s|si|sí)$/i.test(answer);
  },
};
