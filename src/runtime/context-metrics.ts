/** One request. Cumulative usage belongs to the attempt, never to its window. */
export interface ContextMetrics {
  window?: number;
  size?: number;
  lastPromptInput?: number | null;
  lastPromptOutput?: number | null;
  turnBytes?: number;
  threshold?: number;
  folded?: number;
}

export function requestContext(m: ContextMetrics) {
  if (!m.window || m.size === undefined) return;
  // Old journals may have only the last input. Never substitute the attempt's
  // output total, which could include any number of previous generations.
  const source =
    m.lastPromptInput == null
      ? "estimated input"
      : m.lastPromptOutput == null
        ? "reported input"
        : "reported input + output";
  const usedTokens =
    m.lastPromptInput == null
      ? m.size
      : m.lastPromptInput + (m.lastPromptOutput ?? 0);
  return {
    source,
    inputTokens: m.lastPromptInput,
    outputTokens: m.lastPromptOutput,
    usedTokens,
    windowTokens: m.window,
    usedPercent: Math.ceil((100 * usedTokens) / m.window),
    turnBytes: m.turnBytes,
    compactTargetBytes: m.threshold,
    compactInBytes:
      m.threshold === undefined
        ? undefined
        : Math.max(0, m.threshold - (m.turnBytes ?? m.size)),
    compactEstimated: m.turnBytes === undefined,
    folded: m.folded,
  };
}
