// Serves Eva's screen tools to an external agent over MCP, on loopback only and
// for one task. Every call goes back through Eva so its approvals still apply.

import { randomBytes } from 'node:crypto';
import type { ToolDefinition, ToolResult } from '@eva/tools';

export const SCREEN_SERVER = 'eva_screen';

export interface ScreenServer {
  url: string;
  token: string;
  close(): void;
}

interface RpcRequest {
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: unknown; protocolVersion?: string };
}

function toContent(result: ToolResult): { content: unknown[]; isError: boolean } {
  return {
    content: [
      { type: 'text', text: result.summary },
      ...(result.images ?? []).map((image) => ({ type: 'image', data: image.data, mimeType: image.mediaType })),
    ],
    isError: !result.ok,
  };
}

export function serveScreenTools(
  tools: ToolDefinition[],
  call: (tool: ToolDefinition, args: unknown) => Promise<ToolResult>
): ScreenServer {
  const token = randomBytes(24).toString('hex');
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    // An approval can sit unanswered far longer than the default idle timeout.
    idleTimeout: 0,
    async fetch(request) {
      // A browser page can reach loopback; it cannot know the token.
      if (request.headers.get('authorization') !== `Bearer ${token}`) return new Response(null, { status: 401 });
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const message = (await request.json().catch(() => undefined)) as RpcRequest | undefined;
      if (!message?.method) return new Response(null, { status: 400 });
      if (message.id === undefined) return new Response(null, { status: 202 });
      const reply = (body: object) => Response.json({ jsonrpc: '2.0', id: message.id, ...body });

      switch (message.method) {
        case 'initialize':
          return reply({
            result: {
              protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: SCREEN_SERVER, version: '1' },
            },
          });
        case 'ping':
          return reply({ result: {} });
        case 'tools/list':
          return reply({
            result: { tools: tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters })) },
          });
        case 'tools/call': {
          const tool = tools.find((item) => item.name === message.params?.name);
          if (!tool) return reply({ error: { code: -32602, message: 'Unknown tool' } });
          const parsed = tool.schema.safeParse(message.params?.arguments ?? {});
          if (!parsed.success) {
            return reply({ result: toContent({ ok: false, summary: `Invalid arguments: ${parsed.error.message}` }) });
          }
          return reply({ result: toContent(await call(tool, parsed.data)) });
        }
        default:
          return reply({ error: { code: -32601, message: 'Method not found' } });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}/mcp`, token, close: () => void server.stop(true) };
}
