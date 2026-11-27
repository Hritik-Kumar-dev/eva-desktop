import { expect, test } from 'bun:test';
import { EvaDatabase } from '@eva/database';
import { McpManager } from './mcp.js';
import { MemorySecretStore } from './secrets.js';
import type { ToolContext } from '@eva/tools';

test('connects a real stdio MCP server, isolates credentials, executes and disables its tools', async () => {
  const db = new EvaDatabase(':memory:');
  const manager = new McpManager(db, new MemorySecretStore());
  try {
    const server = await manager.save({ name: 'Echo', command: process.execPath, args: [new URL('./fixtures/mcp-server.mjs', import.meta.url).pathname], env: { EVA_MCP_TEST_KEY: 'secret-test-value' } });
    expect(server?.status).toBe('connected');
    expect(server?.tools).toEqual(['echo']);
    expect(JSON.stringify(db.getPreference('mcp.servers', []))).not.toContain('secret-test-value');
    expect(JSON.stringify(manager.list())).not.toContain('secret-test-value');
    const tools = await manager.tools();
    expect(tools[0]?.category).toBe('read');
    expect(await tools[0]!.execute({ value: 'hello' }, {} as ToolContext)).toMatchObject({ ok: true, summary: 'echo:hello:true' });
    await manager.save({ name: 'Echo', command: process.execPath, enabled: false });
    expect(await manager.tools()).toEqual([]);
    await manager.remove(server!.id);
    expect(manager.list()).toEqual([]);
  } finally { await manager.shutdown(); db.close(); }
}, 20_000);
