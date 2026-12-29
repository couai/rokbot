export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Reasoning is a detail of output usage. Missing details do not imply zero.
export function reasoningCount(usage: Record<string, unknown> | undefined): number | null {
  const completion = usage?.completion_tokens_details as Record<string, unknown> | undefined;
  const output = usage?.output_tokens_details as Record<string, unknown> | undefined;
  return count(completion?.reasoning_tokens) ?? count(usage?.reasoning_tokens)
    ?? count(output?.reasoning_tokens) ?? count(usage?.reasoning_output_tokens);
}
