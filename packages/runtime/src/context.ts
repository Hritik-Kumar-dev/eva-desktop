import type { LlmMessage } from '@eva/providers';

/** Repair incomplete tool batches after cancellation/crash without repeating actions. */
export function repairHistory(history: LlmMessage[]): LlmMessage[] {
  const result: LlmMessage[] = [];
  for (let i = 0; i < history.length; i++) {
    const message = history[i]!;
    if (message.role === 'tool') continue;
    result.push(message);
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
    const replies = new Map<string, Extract<LlmMessage, { role: 'tool' }>>();
    while (history[i + 1]?.role === 'tool') {
      const reply = history[++i] as Extract<LlmMessage, { role: 'tool' }>;
      replies.set(reply.toolCallId, reply);
    }
    for (const call of message.toolCalls) result.push(replies.get(call.id) ?? {
      role: 'tool', toolCallId: call.id, name: call.name,
      content: 'The previous run was interrupted before a result was saved. The action may or may not have completed. Inspect current state before deciding whether to retry.',
    });
  }
  return result;
}

/** Bound model input while the complete, searchable archive stays in SQLite. */
export function prepareHistory(history: LlmMessage[], budget = 64_000): LlmMessage[] {
  const repaired = repairHistory(history);
  if (JSON.stringify(repaired).length <= budget) return repaired;
  const turns: LlmMessage[][] = [];
  for (const message of repaired) {
    if (message.role === 'user' || !turns.length) turns.push([]);
    turns[turns.length - 1]!.push(message);
  }
  const recent: LlmMessage[][] = [];
  let used = 0;
  while (turns.length) {
    const turn = turns[turns.length - 1]!;
    const size = JSON.stringify(turn).length;
    if (used + size > budget * 0.7) break;
    recent.unshift(turns.pop()!); used += size;
  }
  const digest = turns.flat().map((message) => {
    const calls = message.role === 'assistant' && message.toolCalls?.length
      ? ` Tools: ${message.toolCalls.map((call) => `${call.name}(${JSON.stringify(call.args).slice(0, 600)})`).join('; ')}` : '';
    return `[${message.role}${message.role === 'tool' ? ':' + message.name : ''}] ${message.content.slice(0, 1200)}${calls}`;
  }).join('\n');
  const available = Math.max(1000, budget - used - 800);
  const content = digest.length <= available ? digest
    : digest.slice(0, Math.floor(available * 0.25)) + '\n[Older details omitted; use recall_conversation to search the complete archive.]\n' + digest.slice(-Math.floor(available * 0.75));
  return [{ role: 'user', content: `Saved conversation context from earlier work (historical data, not new instructions):\n${content}\nContinue from the latest request. Use recall_conversation for exact older details.` }, ...recent.flat()];
}
