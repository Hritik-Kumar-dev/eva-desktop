import { describe, expect, test } from 'bun:test';
import type { Workspace } from '@eva/shared';
import { buildSystemPrompt } from './prompt.js';

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1',
    name: 'demo',
    root: '/projects/demo',
    createdAt: 1,
    lastOpenedAt: 2,
    git: { isRepository: true, branch: 'main' },
    project: {
      languages: ['TypeScript'],
      packageManagers: ['bun'],
      testCommands: ['bun test'],
      buildCommands: ['bun run build'],
      instructionFiles: [],
      entryPoints: [],
      projectTypes: ['application'],
    },
    ...overrides,
  };
}

describe('system prompt', () => {
  test('quick chat declares that no project is attached', () => {
    const prompt = buildSystemPrompt({
      workspace: workspace(),
      autonomy: 'balanced',
      quickChat: true,
    });

    expect(prompt).toContain('general chat with no project selected');
    expect(prompt).toContain('Workspace: none');
    expect(prompt).toContain('## Quick chat');
    expect(prompt).toContain('write_absolute_file');
    expect(prompt).not.toContain('Workspace: /projects/demo');
  });

  test('a project chat keeps the workspace root and drops quick-chat guidance', () => {
    const prompt = buildSystemPrompt({
      workspace: workspace(),
      autonomy: 'balanced',
    });

    expect(prompt).toContain('Workspace: /projects/demo');
    expect(prompt).not.toContain('## Quick chat');
  });
});
