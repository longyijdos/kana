export type ContextUsageSnapshot = {
  readonly usedTokens: number;
  readonly limitTokens: number;
  readonly usedPercent: number;
};

export function calculateContextUsedPercent(
  estimatedTokens: number | undefined,
  contextLimit: number,
): number | undefined {
  if (estimatedTokens === undefined || contextLimit <= 0) {
    return undefined;
  }

  return Math.min(100, Math.max(0, Math.round((estimatedTokens / contextLimit) * 100)));
}

export function createContextUsageSnapshot(
  estimatedTokens: number | undefined,
  contextLimit: number,
): ContextUsageSnapshot | undefined {
  const usedPercent = calculateContextUsedPercent(estimatedTokens, contextLimit);
  if (usedPercent === undefined || estimatedTokens === undefined) {
    return undefined;
  }

  return {
    usedTokens: Math.max(0, Math.round(estimatedTokens)),
    limitTokens: Math.max(1, Math.round(contextLimit)),
    usedPercent,
  };
}

export function formatCompactTokens(tokens: number): string {
  const value = Math.max(0, Math.round(tokens));
  if (value < 1_000) {
    return String(value);
  }
  if (value < 1_000_000) {
    const thousands = value / 1_000;
    const rounded =
      thousands >= 10 || Number.isInteger(thousands)
        ? String(Math.round(thousands))
        : thousands.toFixed(1).replace(/\.0$/, "");
    return `${rounded}k`;
  }
  const millions = value / 1_000_000;
  const rounded = Number.isInteger(millions)
    ? millions.toFixed(0)
    : millions.toFixed(1).replace(/\.0$/, "");
  return `${rounded}M`;
}
