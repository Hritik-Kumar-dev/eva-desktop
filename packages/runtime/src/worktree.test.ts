import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceManager } from './workspace.js';

let root: string;
let worktreesRoot: string;
let manager: WorkspaceManager;

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'eva-worktree-'));
  worktreesRoot = await mkdtemp(path.join(os.tmpdir(), 'eva-worktrees-'));
  await writeFile(path.join(root, 'README.md'), '# demo\n');
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'eva@example.com']);
  git(root, ['config', 'user.name', 'Eva Test']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'initial']);

  manager = new WorkspaceManager({ worktreesRoot });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(worktreesRoot, { recursive: true, force: true });
});

describe('parallel worktree threads', () => {
  test('creates an isolated worktree on its own branch of the project', async () => {
    const project = await manager.add(root);
    const thread = await manager.createWorktree(project.id, { name: 'Fix the parser' });

    expect(thread.worktree?.parentId).toBe(project.id);
    expect(thread.worktree?.parentRoot).toBe(project.root);
    expect(thread.worktree?.branch.startsWith('eva/fix-the-parser-')).toBe(true);
    expect(thread.git.branch).toBe(thread.worktree?.branch);
    expect(thread.root.startsWith(worktreesRoot)).toBe(true);
    expect(await readFile(path.join(thread.root, 'README.md'), 'utf8')).toBe('# demo\n');

    await writeFile(path.join(thread.root, 'README.md'), '# thread change\n');
    // The project checkout is untouched until the branch is merged.
    expect(await readFile(path.join(project.root, 'README.md'), 'utf8')).toBe('# demo\n');
    expect(manager.worktreeThreads(project.id).map((item) => item.id)).toContain(thread.id);
  });

  test('refuses to nest a thread inside another thread', async () => {
    const project = await manager.add(root);
    const thread = await manager.createWorktree(project.id, { name: 'Nested' });
    await expect(manager.createWorktree(thread.id, { name: 'Nope' })).rejects.toThrow(
      'Start a parallel thread from a project'
    );
  });

  test('removes the worktree and keeps the branch by default', async () => {
    const project = await manager.add(root);
    const thread = await manager.createWorktree(project.id, { name: 'Cleanup' });
    const branch = thread.worktree!.branch;

    await manager.removeWorktree(thread.id);

    expect(manager.get(thread.id)).toBeUndefined();
    expect(manager.worktreeThreads(project.id).map((item) => item.id)).not.toContain(thread.id);
    expect(git(root, ['rev-parse', '--verify', `refs/heads/${branch}`])).toMatch(/^[0-9a-f]{40}$/);
  });
});
