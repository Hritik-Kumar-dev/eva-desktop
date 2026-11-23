// Minimal SSE reader for provider streaming responses.
// Handles chunk boundaries, CRLF, comments and multi-line `data:` fields.

export interface SseMessage {
  event?: string;
  data: string;
}

export async function* parseSse(
  body: ReadableStream<Uint8Array> | null
): AsyncGenerator<SseMessage> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flush = (): SseMessage | undefined => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return undefined;
    }
    const message: SseMessage = { data: dataLines.join('\n') };
    if (eventName) message.event = eventName;
    eventName = undefined;
    dataLines = [];
    return message;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) break;
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);

        if (line === '') {
          const message = flush();
          if (message) yield message;
          continue;
        }
        if (line.startsWith(':')) continue;

        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let valuePart = colon === -1 ? '' : line.slice(colon + 1);
        if (valuePart.startsWith(' ')) valuePart = valuePart.slice(1);

        if (field === 'event') eventName = valuePart;
        else if (field === 'data') dataLines.push(valuePart);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      let line = buffer;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.startsWith('data:')) {
        let valuePart = line.slice(5);
        if (valuePart.startsWith(' ')) valuePart = valuePart.slice(1);
        dataLines.push(valuePart);
      }
    }
    const message = flush();
    if (message) yield message;
  } finally {
    reader.releaseLock();
  }
}

export function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

export function ndjsonResponse(lines: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}
