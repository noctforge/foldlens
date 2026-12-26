/**
 * What Claude Code itself does to large tool results. Measured against Claude Code 2.1.358 with a
 * loopback API (docs/DECISIONS.md, "Native behaviour"). Savings are always counted against this,
 * never against the raw size, which would overstate them.
 */
export const BASH_INLINE_LIMIT = 30_000;
export const MCP_INLINE_LIMIT = 50_000;
export const FAILURE_LIMIT = 10_040;
export const PERSISTED_PREVIEW_BYTES = 2_300;

export type Route = 'bash' | 'bash-failed' | 'mcp' | 'read';

export function nativeShownBytes(bytes: number, route: Route): number {
  if (route === 'bash-failed') return Math.min(bytes, FAILURE_LIMIT);
  if (route === 'bash' && bytes > BASH_INLINE_LIMIT) return PERSISTED_PREVIEW_BYTES;
  if (route === 'mcp' && bytes > MCP_INLINE_LIMIT) return PERSISTED_PREVIEW_BYTES;
  return bytes;
}

/** The text a model would actually see without FoldLens. */
export function nativeView(text: string, route: Route): string {
  const shown = nativeShownBytes(text.length, route);
  if (shown === text.length) return text;
  if (route === 'bash-failed') return `${text.slice(0, 5000)}\n\n... [${text.length - 10_000} characters truncated] ...\n\n${text.slice(-5000)}`;
  return `<persisted-output>\nOutput too large. Full output saved to: …\n\nPreview (first 2KB):\n${text.slice(0, 2000)}\n...\n</persisted-output>`;
}
