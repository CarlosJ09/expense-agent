export interface Prices {
  inputPer1M: number;
  outputPer1M: number;
}

export function estimateCostUsd(
  tokens: { inputTokens: number; outputTokens: number },
  prices: Prices,
): number {
  return (
    (tokens.inputTokens * prices.inputPer1M + tokens.outputTokens * prices.outputPer1M) / 1_000_000
  );
}
