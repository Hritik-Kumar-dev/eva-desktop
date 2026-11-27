import { describe, expect, test } from 'bun:test';
import { checkCompletion, isContentMutationCall, isVerificationCall, type VerifiableToolCall } from './verification.js';
const edit: VerifiableToolCall = { name: 'write_file', args: { path: 'a.ts' }, ok: true };
const check: VerifiableToolCall = { name: 'run_command', args: { command: 'bun', args: ['test'] }, ok: true };
const verified = (toolCalls: VerifiableToolCall[]) => checkCompletion({ answer: 'Done', toolCalls }).verified;

describe('verification evidence', () => {
  test('recognizes real command and argv tool inputs', () => {
    for (const [command, args] of [['bun', ['test']], ['npm', ['run', 'check-types']], ['/usr/bin/cargo', ['check']], ['python3', ['-m', 'pytest']], ['pytest', ['-q']]] as const) {
      expect(isVerificationCall({ name: 'run_command', args: { command, args } })).toBe(true);
    }
    expect(isContentMutationCall({ name: 'run_command', args: { command: 'rm', args: ['a.ts'] } })).toBe(true);
    expect(verified([edit, check])).toBe(true);
  });
  test('requires successful verification after the final edit', () => {
    expect(verified([check, edit])).toBe(false);
    expect(verified([edit, check, edit])).toBe(false);
    expect(verified([edit, { ...check, ok: false }])).toBe(false);
    expect(verified([edit, check, { ...check, ok: false }])).toBe(false);
    expect(verified([edit, check, edit, check])).toBe(true);
  });
});
