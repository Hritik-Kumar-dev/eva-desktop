// Typed error taxonomy and recovery hints.
// The failure classifier is adapted from eva-agent/packages/core/src/recovery.ts
// (dependency-free heuristics), extended with codes for runtime and approvals.

export type EvaErrorCode =
  | 'invalid_request'
  | 'method_not_found'
  | 'validation'
  | 'auth_required'
  | 'auth_invalid'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'network'
  | 'provider_unavailable'
  | 'provider_misconfigured'
  | 'agent_unavailable'
  | 'agent_failed'
  | 'agent_timeout'
  | 'workspace_denied'
  | 'path_escape'
  | 'sensitive_path'
  | 'invalid_path'
  | 'approval_denied'
  | 'approval_timeout'
  | 'cancelled'
  | 'tool_timeout'
  | 'tool_failed'
  | 'verification_failed'
  | 'runtime_crashed'
  | 'internal'
  | 'not_implemented';

export class EvaError extends Error {
  readonly code: EvaErrorCode;
  readonly details?: Record<string, unknown>;
  readonly hint?: string;

  constructor(
    code: EvaErrorCode,
    message: string,
    options: { details?: Record<string, unknown>; hint?: string; cause?: unknown } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'EvaError';
    this.code = code;
    this.details = options.details;
    this.hint = options.hint;
  }

  toJSON(): {
    code: EvaErrorCode;
    message: string;
    details?: Record<string, unknown>;
    hint?: string;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
      ...(this.hint ? { hint: this.hint } : {}),
    };
  }

  static from(error: unknown, fallback: EvaErrorCode = 'internal'): EvaError {
    if (error instanceof EvaError) return error;
    if (error instanceof Error) {
      const classified = classifyFailure(error.message);
      if (classified.code !== 'internal') {
        return new EvaError(classified.code, error.message, { hint: classified.hint });
      }
      return new EvaError(fallback, error.message, { cause: error });
    }
    return new EvaError(fallback, typeof error === 'string' ? error : 'Unknown error');
  }
}

export interface FailureHint {
  code: EvaErrorCode;
  summary: string;
  hint: string;
}

const RULES: Array<{ code: EvaErrorCode; test: RegExp; summary: string; hint: string }> = [
  {
    code: 'auth_invalid',
    test: /\b(401|403|unauthorized|invalid[_ ]api[_ ]key|incorrect api key|authentication|bad credentials|permission denied \(publickey\))\b/i,
    summary: 'Authentication was rejected.',
    hint: 'Check the provider API key or GitHub connection in Settings, then retry.',
  },
  {
    code: 'rate_limited',
    test: /\b(429|rate[_ ]limit|too many requests|quota exceeded)\b/i,
    summary: 'The provider rate-limited the request.',
    hint: 'Wait and retry, switch model, or configure a different provider.',
  },
  {
    code: 'network',
    test: /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network error|socket hang up|dns)\b/i,
    summary: 'A network request failed.',
    hint: 'Check connectivity, the provider base URL, and whether the service is running locally.',
  },
  {
    code: 'provider_unavailable',
    test: /\b(503|502|504|overloaded|service unavailable|model not found|no such model)\b/i,
    summary: 'The model provider is unavailable or does not expose that model.',
    hint: 'Test the provider connection and pick an available model.',
  },
  {
    code: 'conflict',
    test: /\b(merge conflict|CONFLICT|non-fast-forward|rejected.*fetch first|would be overwritten)\b/i,
    summary: 'The repository changed underneath the operation.',
    hint: 'Inspect git status/diff and reconcile the conflicting changes before retrying.',
  },
  {
    code: 'verification_failed',
    test: /\b(tests? failed|test suite failed|build failed|type error|compilation failed|assertion failed)\b/i,
    summary: 'Verification did not pass.',
    hint: 'Read the failing output, fix the cause, then rerun the same check.',
  },
  {
    code: 'tool_timeout',
    test: /\b(timed out|timeout|ETIMEDOUT)\b/i,
    summary: 'The operation exceeded its time limit.',
    hint: 'Reduce scope, raise the timeout for a known-slow command, or run it in the background.',
  },
];

export function classifyFailure(message: string): FailureHint {
  for (const rule of RULES) {
    if (rule.test.test(message)) {
      return { code: rule.code, summary: rule.summary, hint: rule.hint };
    }
  }
  return {
    code: 'internal',
    summary: 'The operation failed.',
    hint: 'Inspect the error details and retry; report a bug if it persists.',
  };
}

export function isEvaError(error: unknown): error is EvaError {
  return error instanceof EvaError;
}
