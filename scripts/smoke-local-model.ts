// Manual live smoke test: real local inference + one tool-calling turn through
// Eva Core against a running Ollama daemon.
//
// Usage: bun run scripts/smoke-local-model.ts [model]
// This is not part of `bun test` because it requires Ollama and a downloaded model.

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OllamaAdapter } from '@eva/providers';
import { createCodingRegistry } from '@eva/tools';
import { buildSystemPrompt, runAgentTurn } from '@eva/agent';
import { LocalExecutor } from '@eva/runtime';
import { WorkspaceManager } from '@eva/runtime';
import type { ApprovalGate } from '@eva/agent';

async function main(): Promise<void> {
  const requested = process.argv[2];
  const discovery = new OllamaAdapter(requested ?? 'unused');
  const models = await discovery.listModels();
  const model = requested ?? models[0];
  if (!model) throw new Error('No Ollama models installed. Run `ollama pull <model>` first.');
  console.log(`Using local model: ${model} (available: ${models.join(', ')})`);

  const root = await mkdtemp(path.join(os.tmpdir(), 'eva-smoke-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'README.md'), '# Demo Project\n\nThis is a local test fixture.\n');
  await writeFile(path.join(root, 'src', 'index.ts'), 'export const answer = 42;\n');

  const manager = new WorkspaceManager();
  const workspace = await manager.add(root);
  const executor = new LocalExecutor(workspace);
  const provider = new OllamaAdapter(model, { baseUrl: 'http://127.0.0.1:11434' });

  console.log('1) Plain completion…');
  let text = '';
  for await (const event of provider.stream({
    model,
    messages: [{ role: 'user', content: 'Reply with exactly the word: pong' }],
    maxTokens: 32,
  })) {
    if (event.type === 'text') text += event.text;
  }
  console.log(`   model replied: ${JSON.stringify(text.trim().slice(0, 120))}`);

  console.log('2) Agent turn with tools…');
  const gate: ApprovalGate = {
    request: async () => ({ granted: false, reason: 'smoke test denies high-impact actions' }),
  };
  const result = await runAgentTurn({
    provider,
    providerId: 'local-ollama',
    model,
    role: 'main',
    routeReason: 'local smoke test',
    systemPrompt: buildSystemPrompt({ workspace, autonomy: 'balanced' }),
    tools: createCodingRegistry(),
    toolContext: { executor },
    userMessage: 'Use read_file to read README.md and tell me the project name.',
    autonomy: 'balanced',
    gate,
    maxIterations: 4,
    maxTokens: 512,
    verifyCompletion: false,
    onEvent: (event) => {
      if (event.type === 'tool_start') console.log(`   tool: ${event.name}`);
      if (event.type === 'tool_result') console.log(`   result: ${event.ok ? 'ok' : 'fail'} — ${event.summary}`);
    },
  });

  console.log(`   final: ${result.text.trim().slice(0, 400)}`);
  console.log(`   tool calls: ${result.toolCalls.map((call) => call.name).join(', ') || 'none'}`);

  await rm(root, { recursive: true, force: true });
  if (!result.toolCalls.some((call) => call.name === 'read_file' && call.ok)) {
    throw new Error('The model did not successfully read the fixture.');
  }
  if (!result.text.includes('Demo Project')) throw new Error('The answer did not contain the project name.');
  console.log('OK');
}

main().catch((error) => {
  console.error('Smoke test failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
