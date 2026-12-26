import { describe, expect, test } from 'bun:test';
import { computerTools, ComputerSession } from '@eva/tools';
import { serveScreenTools } from './screen-mcp.js';

describe('screen tools over MCP', () => {
  test('rejects callers without the token and routes calls back to Eva', async () => {
    const called: string[] = [];
    const server = serveScreenTools(computerTools(new ComputerSession()), async (tool) => {
      called.push(tool.name);
      return { ok: true, summary: 'seen', images: [{ mediaType: 'image/jpeg', data: 'AAAA' }] };
    });
    const post = (body: object, token = server.token) =>
      fetch(server.url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    try {
      expect((await post({ id: 1, method: 'tools/list' }, 'wrong')).status).toBe(401);
      const list = (await (await post({ id: 1, method: 'tools/list' })).json()) as { result: { tools: Array<{ name: string }> } };
      expect(list.result.tools.map((tool) => tool.name)).toContain('computer_click');
      expect((await post({ method: 'notifications/initialized' })).status).toBe(202);
      const bad = (await (await post({ id: 2, method: 'tools/call', params: { name: 'computer_click', arguments: {} } })).json()) as { result: { isError: boolean } };
      expect(bad.result.isError).toBe(true);
      expect(called).toEqual([]);
      const ok = (await (await post({ id: 3, method: 'tools/call', params: { name: 'computer_screenshot', arguments: {} } })).json()) as { result: { content: Array<{ type: string }> } };
      expect(ok.result.content.map((block) => block.type)).toEqual(['text', 'image']);
      expect(called).toEqual(['computer_screenshot']);
    } finally {
      server.close();
    }
  });
});
