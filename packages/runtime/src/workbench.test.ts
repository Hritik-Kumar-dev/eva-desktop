// Durable coverage for the Git RPCs behind the desktop workbench. These tests
// drive the real runtime handlers against temporary repositories, including a
// workspace opened below the repository root.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EvaRuntime } from './runtime.js';
import { MemorySecretStore } from './secrets.js';

type StatusEntry = {
  path: string;
  origPath?: string;
  index: string;
  worktree: string;
  staged: boolean;
  unstaged: boolean;
  kind: string;
};

type StatusResult = {
  branch: string;
  ahead: number;
  behind: number;
  status: string;
  entries: StatusEntry[];
};

type DiffResult = {
  path?: string;
  staged: boolean;
  diff: string;
  binary: boolean;
};

const roots: string[] = [];
let dataDir: string;
let runtime: EvaRuntime;
let statusRoot: string;
let statusWorkspace: string;
let projectWorkspace: string;
let hunkRoot: string;
let hunkWorkspace: string;
let subdirRoot: string;
let subdirWorkspace: string;
let plainRoot: string;
let plainWorkspace: string;

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

async function makeRepo(name: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), `eva-workbench-${name}-`));
  roots.push(root);
  git(root, ['init', '-q']);
  git(root, ['config', 'user.name', 'Eva Test']);
  git(root, ['config', 'user.email', 'eva@example.test']);
  return root;
}

async function write(root: string, relative: string, content: string): Promise<void> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

function commitAll(root: string, message = 'initial'): void {
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', message]);
  git(root, ['branch', '-M', 'main']);
}

async function addWorkspace(directory: string): Promise<string> {
  const workspace = (await runtime.handle('workspace.add', { path: directory })) as { id: string };
  return workspace.id;
}

async function status(workspaceId: string): Promise<StatusResult> {
  return (await runtime.handle('git.status', { workspaceId })) as StatusResult;
}

async function diff(workspaceId: string, filePath?: string, staged = false): Promise<DiffResult> {
  return (await runtime.handle('git.diff', {
    workspaceId,
    ...(filePath ? { path: filePath } : {}),
    staged,
  })) as DiffResult;
}

function entry(result: StatusResult, filePath: string): StatusEntry {
  const found = result.entries.find((candidate) => candidate.path === filePath);
  if (!found) throw new Error(`No status entry for ${filePath}: ${JSON.stringify(result.entries)}`);
  return found;
}

function hunkCount(patch: string): number {
  return (patch.match(/^@@ /gm) ?? []).length;
}

/**
 * Build the same single-hunk patch shape the workbench sends. The file headers
 * must use the workspace-relative path even when the repository root is higher
 * up; `git apply` receives the remaining repository prefix separately.
 */
function patchForHunk(fileDiff: string, relativePath: string, index: number): string {
  const lines = fileDiff.split('\n');
  const hunks: string[][] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const line = lines[cursor];
    if (!line || !line.startsWith('@@')) {
      cursor += 1;
      continue;
    }
    const start = cursor;
    cursor += 1;
    while (cursor < lines.length) {
      const current = lines[cursor];
      if (!current || current.startsWith('@@') || current.startsWith('diff --git ')) break;
      cursor += 1;
    }
    hunks.push(lines.slice(start, cursor));
  }

  const hunk = hunks[index];
  if (!hunk) throw new Error(`Diff has no hunk ${index}: ${fileDiff}`);
  while (hunk.at(-1) === '') hunk.pop();
  return [
    `diff --git a/${relativePath} b/${relativePath}`,
    `--- a/${relativePath}`,
    `+++ b/${relativePath}`,
    ...hunk,
    '',
  ].join('\n');
}

const HUNKS_ORIGINAL = [
  'export function total(items: number[]) {',
  '  return items.reduce((sum, item) => sum + item, 0);',
  '}',
  '',
  ...Array.from({ length: 18 }, (_, index) => `// padding ${index + 1}`),
  '',
  'export function label() {',
  "  return 'ready';",
  '}',
  '',
].join('\n');

const HUNKS_MODIFIED = HUNKS_ORIGINAL
  .replace('sum + item, 0', 'sum + item, 1')
  .replace("return 'ready'", "return 'done'");

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'eva-workbench-data-'));
  runtime = await EvaRuntime.create({
    dataDir,
    secretStore: new MemorySecretStore(),
    apiBaseUrl: 'http://127.0.0.1:9',
  });

  // Repository used by status and diff tests. It intentionally contains both
  // staged and unstaged work, a rename, a deletion, and untracked files.
  statusRoot = await makeRepo('status');
  await write(statusRoot, 'README.md', '# root\n');
  await write(statusRoot, 'src/modify.ts', 'line 1\nline 2\nline 3\n');
  await write(statusRoot, 'src/delete.ts', 'delete me\n');
  await write(statusRoot, 'src/old-name.ts', 'export const oldName = true;\n');
  await write(statusRoot, 'project/inner.ts', 'export const inner = 1;\n');
  await write(statusRoot, 'project/keep.ts', 'export const keep = 1;\n');
  commitAll(statusRoot);

  await write(statusRoot, 'src/modify.ts', 'line 1\nline 2 changed\nline 3\n');
  await rm(path.join(statusRoot, 'src/delete.ts'));
  await write(statusRoot, 'src/added.ts', 'export const added = true;\n');
  git(statusRoot, ['add', 'src/added.ts']);
  git(statusRoot, ['mv', 'src/old-name.ts', 'src/renamed.ts']);
  await write(statusRoot, 'notes.txt', 'follow-up ideas\n');
  await write(statusRoot, 'project/inner.ts', 'export const inner = 2;\n');
  await write(statusRoot, 'project/extra.txt', 'project notes\n');

  statusWorkspace = await addWorkspace(statusRoot);
  projectWorkspace = await addWorkspace(path.join(statusRoot, 'project'));

  // Repository used for real hunk staging. Each test starts from a clean index
  // with both modifications present in the working tree.
  hunkRoot = await makeRepo('hunks');
  await write(hunkRoot, 'src/hunks.ts', HUNKS_ORIGINAL);
  commitAll(hunkRoot);
  hunkWorkspace = await addWorkspace(hunkRoot);

  // A workspace opened below the repository root. Hunk patches use workspace
  // relative paths, while git apply needs the repository prefix.
  subdirRoot = await makeRepo('subdir');
  await write(subdirRoot, 'project/src/hunks.ts', HUNKS_ORIGINAL);
  commitAll(subdirRoot);
  await write(subdirRoot, 'project/src/hunks.ts', HUNKS_MODIFIED);
  subdirWorkspace = await addWorkspace(path.join(subdirRoot, 'project'));

  // Non-repository workspace for the actionable failure path.
  plainRoot = await mkdtemp(path.join(os.tmpdir(), 'eva-workbench-plain-'));
  roots.push(plainRoot);
  await write(plainRoot, 'README.md', '# not git\n');
  plainWorkspace = await addWorkspace(plainRoot);
});

beforeEach(async () => {
  // The hunk suites mutate their indexes; reset them so every test is independent.
  git(hunkRoot, ['reset', '--hard', '-q']);
  await write(hunkRoot, 'src/hunks.ts', HUNKS_MODIFIED);
  git(subdirRoot, ['reset', '--hard', '-q']);
  await write(subdirRoot, 'project/src/hunks.ts', HUNKS_MODIFIED);
});

afterAll(async () => {
  await runtime.shutdown();
  await rm(dataDir, { recursive: true, force: true });
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

describe('workbench git status', () => {
  test('reports staged, unstaged, renamed, deleted and untracked entries', async () => {
    const result = await status(statusWorkspace);

    expect(result.branch).toBe('main');
    expect(result.ahead).toBe(0);
    expect(result.behind).toBe(0);
    expect(result.status).toContain('## main');

    expect(entry(result, 'src/added.ts')).toMatchObject({
      index: 'A',
      worktree: ' ',
      staged: true,
      unstaged: false,
      kind: 'A',
    });
    expect(entry(result, 'src/renamed.ts')).toMatchObject({
      origPath: 'src/old-name.ts',
      index: 'R',
      worktree: ' ',
      staged: true,
      unstaged: false,
      kind: 'R',
    });
    expect(entry(result, 'src/modify.ts')).toMatchObject({
      index: ' ',
      worktree: 'M',
      staged: false,
      unstaged: true,
      kind: 'M',
    });
    expect(entry(result, 'src/delete.ts')).toMatchObject({
      index: ' ',
      worktree: 'D',
      staged: false,
      unstaged: true,
      kind: 'D',
    });
    expect(entry(result, 'notes.txt')).toMatchObject({
      index: '?',
      worktree: '?',
      staged: false,
      unstaged: true,
      kind: '?',
    });

    expect(result.entries.filter((item) => item.staged)).toHaveLength(2);
    expect(result.entries.filter((item) => item.unstaged)).toHaveLength(5);
  });

  test('normalizes paths for a workspace below the repository root', async () => {
    const result = await status(projectWorkspace);

    expect(result.branch).toBe('main');
    expect(result.entries.map((item) => item.path).sort()).toEqual(['extra.txt', 'inner.ts']);
    expect(result.entries.some((item) => item.path.startsWith('project/'))).toBe(false);
    expect(entry(result, 'inner.ts')).toMatchObject({ kind: 'M', unstaged: true, staged: false });
    expect(entry(result, 'extra.txt')).toMatchObject({ kind: '?', unstaged: true });
  });

  test('fails with an actionable error outside a Git repository', async () => {
    let failure: unknown;
    try {
      await runtime.handle('git.status', { workspaceId: plainWorkspace });
    } catch (reason) {
      failure = reason;
    }

    expect(failure).toMatchObject({ code: 'tool_failed' });
    expect(String(failure)).toMatch(/not a git repository/i);
  });
});

describe('workbench git diff', () => {
  test('returns the unstaged working-tree diff for a modified file', async () => {
    const result = await diff(statusWorkspace, 'src/modify.ts');

    expect(result.path).toBe('src/modify.ts');
    expect(result.staged).toBe(false);
    expect(result.binary).toBe(false);
    expect(result.diff).toContain('-line 2');
    expect(result.diff).toContain('+line 2 changed');
  });

  test('separates the staged diff from the working-tree diff', async () => {
    const staged = await diff(statusWorkspace, 'src/added.ts', true);
    expect(staged.staged).toBe(true);
    expect(staged.diff).toContain('new file mode');
    expect(staged.diff).toContain('+export const added = true;');

    const working = await diff(statusWorkspace, 'src/added.ts', false);
    expect(working.staged).toBe(false);
    expect(working.diff.trim()).toBe('');
  });

  test('shows real content for untracked files', async () => {
    const result = await diff(statusWorkspace, 'notes.txt');

    expect(result.path).toBe('notes.txt');
    expect(result.diff).toContain('+follow-up ideas');
    expect(result.binary).toBe(false);
  });

  test('shows the deletion of a tracked file', async () => {
    const result = await diff(statusWorkspace, 'src/delete.ts');

    expect(result.diff).toContain('deleted file mode');
    expect(result.diff).toContain('-delete me');
  });


  test('resolves a path inside a subdirectory workspace', async () => {
    const result = await diff(projectWorkspace, 'inner.ts');

    expect(result.path).toBe('inner.ts');
    expect(result.diff).toContain('+export const inner = 2;');
  });

  test('refuses a path outside the workspace', async () => {
    await expect(diff(statusWorkspace, '../etc/passwd')).rejects.toMatchObject({ code: 'path_escape' });
  });
});

describe('workbench hunk staging', () => {
  test('stages and unstages one hunk without touching the other', async () => {
    const working = await diff(hunkWorkspace, 'src/hunks.ts');
    expect(hunkCount(working.diff)).toBe(2);

    const secondHunk = patchForHunk(working.diff, 'src/hunks.ts', 1);
    const stagedResult = await runtime.handle('git.stageHunk', {
      workspaceId: hunkWorkspace,
      path: 'src/hunks.ts',
      patch: secondHunk,
    });
    expect(stagedResult).toMatchObject({ staged: true, path: 'src/hunks.ts' });

    const staged = await diff(hunkWorkspace, 'src/hunks.ts', true);
    expect(hunkCount(staged.diff)).toBe(1);
    expect(staged.diff).toContain("+  return 'done';");
    expect(staged.diff).not.toContain('sum + item, 1');

    const remaining = await diff(hunkWorkspace, 'src/hunks.ts');
    expect(remaining.diff).toContain('+  return items.reduce((sum, item) => sum + item, 1);');
    expect(remaining.diff).not.toContain("+  return 'done';");

    const statusAfterStage = await status(hunkWorkspace);
    expect(entry(statusAfterStage, 'src/hunks.ts')).toMatchObject({
      kind: 'M',
      staged: true,
      unstaged: true,
    });

    const firstStagedHunk = patchForHunk(staged.diff, 'src/hunks.ts', 0);
    const unstagedResult = await runtime.handle('git.unstageHunk', {
      workspaceId: hunkWorkspace,
      path: 'src/hunks.ts',
      patch: firstStagedHunk,
    });
    expect(unstagedResult).toMatchObject({ unstaged: true, path: 'src/hunks.ts' });

    const restored = await diff(hunkWorkspace, 'src/hunks.ts');
    expect(hunkCount(restored.diff)).toBe(2);
    expect((await diff(hunkWorkspace, 'src/hunks.ts', true)).diff.trim()).toBe('');
    expect(entry(await status(hunkWorkspace), 'src/hunks.ts')).toMatchObject({
      staged: false,
      unstaged: true,
    });
  });

  test('applies hunk patches when the workspace is below the repository root', async () => {
    const working = await diff(subdirWorkspace, 'src/hunks.ts');
    expect(working.path).toBe('src/hunks.ts');
    expect(hunkCount(working.diff)).toBe(2);

    const secondHunk = patchForHunk(working.diff, 'src/hunks.ts', 1);
    await runtime.handle('git.stageHunk', {
      workspaceId: subdirWorkspace,
      path: 'src/hunks.ts',
      patch: secondHunk,
    });

    const staged = await diff(subdirWorkspace, 'src/hunks.ts', true);
    expect(hunkCount(staged.diff)).toBe(1);
    expect(staged.diff).toContain("+  return 'done';");

    const remaining = await diff(subdirWorkspace, 'src/hunks.ts');
    expect(remaining.diff).toContain('+  return items.reduce((sum, item) => sum + item, 1);');
    expect(remaining.diff).not.toContain("+  return 'done';");
  });

  test('rejects a patch that targets a different file', async () => {
    const working = await diff(hunkWorkspace, 'src/hunks.ts');
    const patch = patchForHunk(working.diff, 'src/other.ts', 1);

    await expect(
      runtime.handle('git.stageHunk', {
        workspaceId: hunkWorkspace,
        path: 'src/hunks.ts',
        patch,
      })
    ).rejects.toMatchObject({ code: 'validation' });
  });

  test('rejects a patch containing more than one file', async () => {
    const working = await diff(hunkWorkspace, 'src/hunks.ts');
    const first = patchForHunk(working.diff, 'src/hunks.ts', 0);
    const second = patchForHunk(working.diff, 'src/hunks.ts', 1);

    await expect(
      runtime.handle('git.stageHunk', {
        workspaceId: hunkWorkspace,
        path: 'src/hunks.ts',
        patch: `${first}${second}`,
      })
    ).rejects.toMatchObject({ code: 'validation' });
  });

  test('does not report success when git skips an already applied hunk', async () => {
    const working = await diff(hunkWorkspace, 'src/hunks.ts');
    const patch = patchForHunk(working.diff, 'src/hunks.ts', 1);

    await runtime.handle('git.stageHunk', {
      workspaceId: hunkWorkspace,
      path: 'src/hunks.ts',
      patch,
    });
    await expect(
      runtime.handle('git.stageHunk', {
        workspaceId: hunkWorkspace,
        path: 'src/hunks.ts',
        patch,
      })
    ).rejects.toMatchObject({ code: 'tool_failed' });
  });
});
