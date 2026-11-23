import { redactForLog } from '@eva/shared';

/** Diagnostics go to stderr; stdout is reserved for protocol frames. */
export function log(level: 'info' | 'warn' | 'error', message: string, meta?: unknown): void {
  const record: Record<string, unknown> = {
    at: new Date().toISOString(),
    level,
    message,
  };
  if (meta !== undefined) record.meta = redactForLog(meta);
  process.stderr.write(`${JSON.stringify(record)}\n`);
}
