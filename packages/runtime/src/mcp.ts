import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { EvaDatabase } from '@eva/database';
import type { ToolDefinition } from '@eva/tools';
import { redactString } from '@eva/shared';
import type { SecretStore } from './secrets.js';

export const mcpConfigSchema = z.object({
  id: z.string().optional(), name: z.string().min(1).max(60), enabled: z.boolean().default(true),
  transport: z.enum(['stdio', 'http', 'sse']).default('stdio'),
  command: z.string().min(1).optional(), args: z.array(z.string()).default([]), cwd: z.string().optional(),
  url: z.string().url().optional(), env: z.record(z.string()).optional(), headers: z.record(z.string()).optional(),
}).strict().superRefine((config, ctx) => {
  if (config.transport === 'stdio' && !config.command) ctx.addIssue({ code: 'custom', message: 'A stdio server needs a command' });
  if (config.transport !== 'stdio' && (!config.url || !/^https?:/.test(config.url))) ctx.addIssue({ code: 'custom', message: 'A remote server needs an http(s) URL' });
  if (config.url) { const url = new URL(config.url); if (url.username || url.password || url.search) ctx.addIssue({ code: 'custom', message: 'Put credentials in headers, not the URL' }); }
});
type Config = z.infer<typeof mcpConfigSchema> & { id: string };
interface Connection { client: Client; tools: Tool[] }

export class McpManager {
  private connections = new Map<string, Connection>();
  private connecting = new Map<string, Promise<Connection>>();
  private errors = new Map<string, string>();
  constructor(private db: EvaDatabase, private secrets: SecretStore) {}
  private configs() { return this.db.getPreference<Config[]>('mcp.servers', []); }
  list() {
    return this.configs().map((config) => ({ ...config, status: !config.enabled ? 'disabled' : this.connections.has(config.id) ? 'connected' : this.connecting.has(config.id) ? 'connecting' : 'disconnected',
      tools: this.connections.get(config.id)?.tools.map((tool) => tool.name) ?? [], error: this.errors.get(config.id) }));
  }
  async save(input: unknown) {
    const parsed = mcpConfigSchema.parse(input);
    const configs = this.configs();
    const existing = configs.find((config) => config.id === parsed.id || config.name === parsed.name);
    const id = existing?.id ?? randomUUID();
    const { env, headers, ...publicConfig } = parsed;
    if (env !== undefined || headers !== undefined) {
      const previous = JSON.parse(await this.secrets.get(`mcp.${id}`) ?? '{}');
      await this.secrets.set(`mcp.${id}`, JSON.stringify({ env: env ?? previous.env, headers: headers ?? previous.headers }));
    }
    const config = { ...publicConfig, id };
    this.db.setPreference('mcp.servers', [...configs.filter((item) => item.id !== id), config]);
    await this.disconnect(id);
    if (config.enabled) await this.connect(id).catch(() => {});
    return this.list().find((item) => item.id === id);
  }
  async remove(id: string) {
    await this.disconnect(id);
    this.db.setPreference('mcp.servers', this.configs().filter((config) => config.id !== id));
    await this.secrets.delete(`mcp.${id}`);
  }
  async connect(id: string): Promise<Connection> {
    if (this.connections.has(id)) return this.connections.get(id)!;
    if (this.connecting.has(id)) return this.connecting.get(id)!;
    const config = this.configs().find((item) => item.id === id);
    if (!config?.enabled) throw new Error('MCP server is disabled or missing');
    const promise = this.open(config).finally(() => this.connecting.delete(id));
    this.connecting.set(id, promise); return promise;
  }
  private async open(config: Config): Promise<Connection> {
    const client = new Client({ name: 'eva-desktop', version: '0.1.0' }, { capabilities: {} });
    try {
      const secret = JSON.parse(await this.secrets.get(`mcp.${config.id}`) ?? '{}');
      const baseEnv: Record<string, string> = {};
      for (const key of ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'windir', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']) {
        const value = process.env[key];
        if (value !== undefined) baseEnv[key] = value;
      }
      const transport = config.transport === 'stdio'
        ? new StdioClientTransport({ command: config.command!, args: config.args, cwd: config.cwd, env: { ...baseEnv, ...secret.env }, stderr: 'ignore' })
        : config.transport === 'sse'
          ? new SSEClientTransport(new URL(config.url!), { requestInit: { headers: secret.headers } })
          : new StreamableHTTPClientTransport(new URL(config.url!), { requestInit: { headers: secret.headers } });
      await client.connect(transport, { timeout: 15_000 });
      const tools: Tool[] = []; let cursor: string | undefined;
      const seen = new Set<string>();
      do { if (cursor && seen.has(cursor)) throw new Error('MCP server repeated a pagination cursor'); if (cursor) seen.add(cursor); const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 15_000 }); tools.push(...page.tools); cursor = page.nextCursor; } while (cursor && tools.length < 500);
      const connection = { client, tools };
      this.connections.set(config.id, connection); this.errors.delete(config.id);
      client.onclose = () => { if (this.connections.get(config.id) === connection) this.connections.delete(config.id); };
      return connection;
    } catch (error) {
      await client.close().catch(() => {});
      const message = redactString(error instanceof Error ? error.message : String(error));
      this.errors.set(config.id, message); throw new Error(message);
    }
  }
  async disconnect(id: string) {
    await this.connecting.get(id)?.catch(() => {});
    const connection = this.connections.get(id);
    this.connections.delete(id);
    await connection?.client.close().catch(() => {});
  }
  async tools(): Promise<ToolDefinition[]> {
    const definitions: ToolDefinition[] = [];
    await Promise.all(this.configs().filter((config) => config.enabled).map(async (config) => {
      try {
        const connection = await this.connect(config.id);
        for (const tool of connection.tools) {
          const suffix = createHash('sha256').update(`${config.id}:${tool.name}`).digest('hex').slice(0, 10);
          definitions.push({
            name: `mcp_${tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 47)}_${suffix}`,
            description: `[${config.name}] ${tool.description ?? tool.name}`,
            category: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true ? 'read' : 'external',
            parameters: tool.inputSchema as Record<string, unknown>, schema: z.record(z.unknown()),
            execute: async (args, context) => {
              const result = await connection.client.callTool({ name: tool.name, arguments: args }, undefined, { timeout: 120_000, signal: context.signal });
              const content = Array.isArray(result.content) ? result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n') : '';
              return { ok: !result.isError, summary: content.slice(0, 1500) || `${config.name}: ${tool.name}`,
                data: { content: content.slice(0, 60_000), structuredContent: result.structuredContent },
                ...(result.isError ? { error: { code: 'tool_failed', message: content.slice(0, 1500) } } : {}) };
            },
          });
        }
      } catch { /* An unavailable optional integration must not break the agent. Status is visible in Settings. */ }
    }));
    return definitions;
  }
  async shutdown() { await Promise.allSettled(this.configs().map((config) => this.disconnect(config.id))); }
}
