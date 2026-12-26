/** Minimal, tolerant view of a Claude Code JSONL transcript line. */
export interface TranscriptLine {
  type?: string;
  subtype?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  agentId?: string;
  sessionId?: string;
  timestamp?: string;
  origin?: { kind?: string };
  toolUseResult?: unknown;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    content?: unknown;
    usage?: Record<string, unknown>;
  };
}

export interface Block {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export const blocksOf = (l: TranscriptLine): Block[] => {
  const c = l.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c.filter((b): b is Block => typeof b === 'object' && b !== null) : [];
};

export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && typeof b === 'object' && typeof (b as Block).text === 'string' ? (b as Block).text : '')).join('\n');
}

/** Text a person typed, or null for tool results, reminders, slash-command echoes and summaries. */
export function humanText(l: TranscriptLine): string | null {
  if (l.type !== 'user' || l.isMeta || l.isSidechain || l.isCompactSummary || l.toolUseResult !== undefined) return null;
  if (l.origin?.kind !== undefined && l.origin.kind !== 'human') return null;
  const blocks = blocksOf(l);
  if (blocks.some((b) => b.type === 'tool_result')) return null;
  const text = blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
  if (text === '' || /^<(?:command-|local-command|bash-)/.test(text) || text.startsWith('This session is being continued')) return null;
  return text;
}

export const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
export const contextTokens = (u: Record<string, unknown>): number => num(u['input_tokens']) + num(u['cache_read_input_tokens']) + num(u['cache_creation_input_tokens']);
