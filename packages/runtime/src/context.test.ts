import { describe, expect, test } from 'bun:test';
import { prepareHistory, repairHistory } from './context.js';
import type { LlmMessage } from '@eva/providers';

describe('durable conversation context', () => {
  test('repairs incomplete batches without discarding completed tools', () => {
    const history: LlmMessage[] = [
      { role: 'user', content: 'Change the project' },
      { role: 'assistant', content: '', toolCalls: [
        { id: 'a', name: 'write_file', args: { path: 'a' } },
        { id: 'b', name: 'run_tests', args: {} },
      ] },
      { role: 'tool', toolCallId: 'a', name: 'write_file', content: 'Saved' },
    ];
    const repaired = repairHistory(history);
    expect(repaired[2]?.content).toBe('Saved');
    expect(repaired[3]?.content).toContain('Inspect current state');
    expect(history).toHaveLength(3);
    expect(prepareHistory(repaired)).toEqual(repaired);
  });
  test('bounds long prompts at turn boundaries and retains latest details', () => {
    const history: LlmMessage[] = Array.from({ length: 100 }, (_, i) => [
      { role: 'user', content: `Goal ${i}: ${'x'.repeat(1000)}` } as LlmMessage,
      { role: 'assistant', content: `Outcome ${i}` } as LlmMessage,
    ]).flat();
    const result = prepareHistory(history, 8000);
    expect(JSON.stringify(result).length).toBeLessThan(8500);
    expect(result[0]?.content).toContain('recall_conversation');
    expect(result.at(-1)?.content).toBe('Outcome 99');
    expect(history).toHaveLength(200);
  });
});
