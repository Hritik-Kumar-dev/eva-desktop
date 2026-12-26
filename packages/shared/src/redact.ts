// Secret redaction for logs, error details and telemetry.
// Applied centrally so a provider key can never reach a log sink.

const PATTERNS: Array<{ name: string; re: RegExp; replace: string }> = [
  { name: 'openai', re: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replace: 'sk-***' },
  { name: 'anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, replace: 'sk-ant-***' },
  { name: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, replace: 'github_pat_***' },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, replace: 'gh*_***' },
  { name: 'google-api-key', re: /\bAIza[A-Za-z0-9_-]{20,}\b/g, replace: 'AIza***' },
  { name: 'google-api-key-v2', re: /\bAQ\.[A-Za-z0-9_-]{20,}\b/g, replace: 'AQ.***' },
  { name: 'aws-access-key', re: /\bAKIA[A-Z0-9]{12,}\b/g, replace: 'AKIA***' },
  { name: 'slack', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: 'xox*-***' },
  {
    name: 'authorization-header',
    re: /\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replace: '$1 ***',
  },
  {
    name: 'git-credential-url',
    re: /(https?:\/\/)[^/@\s:]+:[^/@\s]+@/g,
    replace: '$1***:***@',
  },
  {
    name: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: 'jwt.***',
  },
  {
    name: 'private-key-block',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: '-----BEGIN PRIVATE KEY-----***-----END PRIVATE KEY-----',
  },
];

const REDACTED_KEY_VALUE = '[redacted]';

export function redactString(input: string, extraSecrets: readonly string[] = []): string {
  let output = input;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      output = output.split(secret).join(REDACTED_KEY_VALUE);
    }
  }
  for (const pattern of PATTERNS) {
    pattern.re.lastIndex = 0;
    output = output.replace(pattern.re, pattern.replace);
  }
  return output;
}

const SECRET_FIELD = /(api[_-]?key|secret|password|passwd|token|private[_-]?key|authorization|credential)/i;

/**
 * Deep-redacts an object for logging. Keys that look like credentials are
 * replaced wholesale; strings are pattern-scrubbed; cycles are broken.
 */
export function redactForLog(value: unknown, extraSecrets: readonly string[] = []): unknown {
  const seen = new WeakSet<object>();

  const walk = (input: unknown, depth: number): unknown => {
    if (depth > 8) return '[depth-limit]';
    if (typeof input === 'string') return redactString(input, extraSecrets);
    if (input === null || typeof input !== 'object') return input;
    if (seen.has(input)) return '[circular]';
    seen.add(input);

    if (Array.isArray(input)) return input.map((item) => walk(item, depth + 1));

    const output: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
      if (SECRET_FIELD.test(key) && typeof raw === 'string' && raw.length > 0) {
        output[key] = REDACTED_KEY_VALUE;
      } else {
        output[key] = walk(raw, depth + 1);
      }
    }
    return output;
  };

  return walk(value, 0);
}

export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) {
      if (SECRET_FIELD.test(key)) parsed.searchParams.set(key, REDACTED_KEY_VALUE);
    }
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    return redactString(url);
  }
}
