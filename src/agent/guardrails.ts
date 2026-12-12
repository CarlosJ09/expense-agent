// Limits the loop enforces no matter what the model does. The model can be
// wrong, confused or manipulated by an email; these checks are plain code.

export const DEFAULT_MAX_STEPS = 15;
export const DEFAULT_TOKEN_BUDGET = 300_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

/** Caps spend per run: a looping model burns tokens fast because each step resends the whole history. */
export function isOverBudget(
  totals: { inputTokens: number; outputTokens: number },
  tokenBudget: number,
): boolean {
  return totals.inputTokens + totals.outputTokens > tokenBudget;
}

export interface ApprovalRequest {
  toolName: string;
  args: unknown;
  /** One-line, human-readable description of what will change. */
  summary: string;
}

/** Decides whether a needs_approval tool call may run. */
export type Approver = (request: ApprovalRequest) => Promise<boolean>;

/** Safe default when nobody can approve: risky actions simply don't happen. */
export const denyAll: Approver = async () => false;

export class ToolTimeoutError extends Error {}

/** Rejects if `promise` doesn't settle within `ms`. The timer is cleared either way. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms)) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolTimeoutError(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
