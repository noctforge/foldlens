/** Minimal, tolerant view of a Claude Code JSONL transcript line. */
export interface TranscriptLine {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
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

/**
 * Is that tool call on the branch the conversation is on now? After a rewind the transcript still has
 * the abandoned branch, but Claude does not. Unknown counts as yes: a pointer names the way to the full text.
 */
export function onCurrentBranch(lines: TranscriptLine[], toolUseId: string): boolean {
  const main = lines.filter((l) => l.uuid && !l.isSidechain);
  const byId = new Map(main.map((l) => [l.uuid!, l]));
  const target = main.find((l) => l.type === 'assistant' && blocksOf(l).some((b) => b.id === toolUseId));
  if (!target) return true;
  let at = main.at(-1);
  for (let i = 0; at && i <= main.length; i++) {
    // Parallel calls are lines of one message, and only one of them is an ancestor of what follows.
    if (at === target || (at.message?.id !== undefined && at.message.id === target.message?.id)) return true;
    if (!at.parentUuid) return false;
    at = byId.get(at.parentUuid);
  }
  return true;
}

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
