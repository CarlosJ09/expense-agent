/**
 * The person on the other side of the agent. The CLI implements this with
 * terminal prompts, the Telegram bot with chat messages, evals with a script.
 */
export interface Human {
  /** Ask a free-form question and wait for the answer. */
  ask(question: string): Promise<string>;
  /** Ask for a yes/no approval. */
  confirm(prompt: string): Promise<boolean>;
}

/**
 * For runs with nobody watching (cron). Questions get a fixed reply that tells
 * the model to move on, and every approval is denied: unattended runs must never
 * change stored data.
 */
export const unattendedHuman: Human = {
  async ask() {
    return "Nobody is available to answer right now. Don't wait: save anything uncertain with a low confidence so it is flagged for review, and continue.";
  },
  async confirm() {
    return false;
  },
};
