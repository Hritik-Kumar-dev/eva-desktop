// Runtime entry point. Reads NDJSON requests from stdin, writes NDJSON responses
// and events to stdout, and diagnostics to stderr.
//
// stdout is protocol-only. Nothing else may write to it.

import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  EvaError,
  PROTOCOL_VERSION,
  clientMethods,
  parseRequest,
  type ClientMethod,
  type EvaEvent,
} from '@eva/shared';
import { createEvaRuntime } from './runtime.js';
import { log } from './log.js';

function defaultDataDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'eva-desktop');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'eva-desktop');
  }
  const base = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'eva-desktop');
}

function write(frame: unknown): void {
  if (process.stdout.writableEnded) return;
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

async function main(): Promise<void> {
  const dataDir = process.env.EVA_DATA_DIR ?? defaultDataDir();
  await mkdir(dataDir, { recursive: true });

  const runtime = await createEvaRuntime({
    dataDir,
    ...(process.env.EVA_API_URL ? { apiBaseUrl: process.env.EVA_API_URL } : {}),
    emit: (event: EvaEvent) => write({ v: PROTOCOL_VERSION, event }),
  });

  write({
    v: PROTOCOL_VERSION,
    event: { type: 'runtime.ready', version: runtime.version, protocolVersion: PROTOCOL_VERSION },
  });

  const methods = new Set<string>(clientMethods);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  let queue = Promise.resolve();

  lines.on('line', (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      if (line.length > 1024 * 1024) {
        log('warn', 'dropping oversized frame');
        return;
      }

      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        write({
          v: PROTOCOL_VERSION,
          id: null,
          error: { code: 'invalid_request', message: 'Frame is not valid JSON' },
        });
        return;
      }

      const parsed = parseRequest(raw);
      if (!parsed.ok) {
        if (parsed.id !== null) {
          write({
            v: PROTOCOL_VERSION,
            id: parsed.id,
            error: { code: 'invalid_request', message: parsed.message },
          });
        } else {
          log('warn', 'invalid frame without an id', parsed.message);
        }
        return;
      }

      const request = parsed.value;
      if (!methods.has(request.method)) {
        write({
          v: PROTOCOL_VERSION,
          id: request.id,
          error: { code: 'method_not_found', message: `Unknown method: ${request.method}` },
        });
        return;
      }

      try {
        const result = await runtime.handle(request.method as ClientMethod, request.params ?? {});
        write({ v: PROTOCOL_VERSION, id: request.id, result: result ?? null });
      } catch (error) {
        const eva = EvaError.from(error);
        if (eva.code === 'internal') log('error', 'request failed', { method: request.method, message: eva.message });
        write({
          v: PROTOCOL_VERSION,
          id: request.id,
          error: {
            code: eva.code,
            message: eva.message,
            ...(eva.hint ? { data: { hint: eva.hint } } : {}),
          },
        });
      }
    });
  });

  const shutdown = async (signal: string) => {
    log('info', `shutting down (${signal})`);
    lines.close();
    await runtime.shutdown().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(0);
  });

  lines.on('close', () => {
    void queue.finally(() => shutdown('stdin closed'));
  });
}

main().catch((error) => {
  log('error', 'runtime failed to start', EvaError.from(error).message);
  process.exit(1);
});
