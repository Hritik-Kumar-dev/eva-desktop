import { EvaError } from '@eva/shared';
import type { LlmToolSpec } from '@eva/providers';
import {
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
  toLlmTool,
  fail,
} from './types.js';

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(tools: ToolDefinition[] = []) {
    for (const tool of tools) this.register(tool);
  }

  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool already registered: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  names(): string[] {
    return this.list().map((tool) => tool.name);
  }

  toLlmTools(): LlmToolSpec[] {
    return this.list().map(toLlmTool);
  }

  /** Validates arguments and executes. Never bypasses the caller's gate. */
  async execute(name: string, rawArgs: unknown, context: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return fail('tool_failed', `Unknown tool: ${name}`, 'The model asked for a tool that does not exist.');
    }

    const parsed = tool.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'args'}: ${issue.message}`)
        .join('; ');
      return fail('validation', `Invalid arguments for ${name}: ${issues}`);
    }

    try {
      return await tool.execute(parsed.data, context);
    } catch (error) {
      const eva = EvaError.from(error, 'tool_failed');
      return fail(eva.code, eva.message, eva.hint);
    }
  }
}
