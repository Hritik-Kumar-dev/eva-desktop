import { describe, expect, test } from 'bun:test';
import {
  PROTOCOL_VERSION,
  eventSchema,
  parseParams,
  parseRequest,
} from './protocol.js';
import { redactForLog, redactString } from './redact.js';
import { classifyFailure, EvaError } from './errors.js';

describe('protocol frames', () => {
  test('accepts a valid request', () => {
    const parsed = parseRequest({
      v: PROTOCOL_VERSION,
      id: 7,
      method: 'workspace.add',
      params: { path: '/tmp/project' },
    });
    expect(parsed.ok).toBe(true);
  });

  test('rejects an unknown protocol version and preserves the id', () => {
    const parsed = parseRequest({ v: 99, id: 'abc', method: 'runtime.hello' });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.id).toBe('abc');
  });

  test('rejects unknown params fields', () => {
    const result = parseParams('chat.send', {
      workspaceId: 'w1',
      content: 'hi',
      injected: true,
    });
    expect(result.ok).toBe(false);
  });

  test('validates approval responses', () => {
    expect(parseParams('approval.respond', { approvalId: 'a', granted: true }).ok).toBe(true);
    expect(parseParams('approval.respond', { approvalId: 'a' }).ok).toBe(false);
  });

  test('rejects empty chat content', () => {
    expect(parseParams('chat.send', { workspaceId: 'w', content: '' }).ok).toBe(false);
  });
});

describe('events', () => {
  test('validates a streamed delta', () => {
    const result = eventSchema.safeParse({
      type: 'assistant.delta',
      taskId: 't',
      conversationId: 'c',
      text: 'hello',
    });
    expect(result.success).toBe(true);
  });

  test('rejects an event with a bad category', () => {
    const result = eventSchema.safeParse({
      type: 'tool.started',
      taskId: 't',
      callId: '1',
      name: 'read_file',
      category: 'nonsense',
      args: {},
    });
    expect(result.success).toBe(false);
  });
});

describe('redaction', () => {
  test('scrubs common key formats in strings', () => {
    const input =
      'key sk-abcdefgh12345678 token ghp_abcdefghijklmnopqrstuvwxyz0123 url https://user:pw@github.com/x';
    const output = redactString(input);
    expect(output).not.toContain('abcdefgh12345678');
    expect(output).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123');
    expect(output).not.toContain('user:pw@');
  });

  test('scrubs the newer Google API key format', () => {
    const output = redactString('key AQ.not-a-real-key_EXAMPLE_0000000000');
    expect(output).toBe('key AQ.***');
  });

  test('scrubs explicit secrets even without a known pattern', () => {
    expect(redactString('value=super-secret-value', ['super-secret-value'])).toBe(
      'value=[redacted]'
    );
  });

  test('deep-redacts credential-shaped fields but keeps structure', () => {
    const output = redactForLog({
      provider: 'openai',
      apiKey: 'plain-value-that-does-not-match-a-pattern',
      nested: { authorization: 'Bearer xyz' },
      list: ['safe'],
    }) as Record<string, unknown>;
    expect(output.provider).toBe('openai');
    expect(output.apiKey).toBe('[redacted]');
    expect((output.nested as Record<string, unknown>).authorization).toBe('[redacted]');
    expect(output.list).toEqual(['safe']);
  });

  test('handles circular objects', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    const output = redactForLog(a) as Record<string, unknown>;
    expect(output.self).toBe('[circular]');
  });

  test('redacts private key blocks', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----';
    expect(redactString(pem)).not.toContain('MIIabc');
  });
});

describe('errors', () => {
  test('classifies rate limits and auth failures', () => {
    expect(classifyFailure('HTTP 429 rate limit exceeded').code).toBe('rate_limited');
    expect(classifyFailure('401 Unauthorized: invalid api key').code).toBe('auth_invalid');
  });

  test('EvaError serialises code and hint', () => {
    const error = new EvaError('path_escape', 'outside', { hint: 'pick a file in the workspace' });
    expect(error.toJSON()).toEqual({
      code: 'path_escape',
      message: 'outside',
      hint: 'pick a file in the workspace',
    });
  });

  test('wraps unknown errors', () => {
    const wrapped = EvaError.from(new Error('tests failed: 2 failing'));
    expect(wrapped.code).toBe('verification_failed');
  });
});
