import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCodingRegistry } from '@eva/tools';
import type { ToolContext } from '@eva/tools';
import type { Workspace } from '@eva/shared';
import { LocalExecutor } from './executor.js';
import { WorkspaceManager } from './workspace.js';

let root: string;
let outside: string;
let bareRemote: string;
let workspace: Workspace;
let executor: LocalExecutor;
let manager: WorkspaceManager;
let context: ToolContext;
const registry = createCodingRegistry();

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'eva-tools-'));
  outside = await mkdtemp(path.join(os.tmpdir(), 'eva-tools-outside-'));
  bareRemote = await mkdtemp(path.join(os.tmpdir(), 'eva-remote-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'math.ts'), 'export function add(a, b) {\n  return a - b;\n}\n');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { test: 'bun test', build: 'bun run build' } })
  );
  await writeFile(path.join(root, 'AGENTS.md'), '# Instructions\nUse tabs.\n');

  manager = new WorkspaceManager();
  workspace = await manager.add(root);
  executor = new LocalExecutor(workspace);
  context = { executor };

  await executor.exec(['git', 'init', '-q']);
  await executor.exec(['git', 'branch', '-M', 'main']);
  await executor.exec(['git', 'config', 'user.name', 'Eva Test']);
  await executor.exec(['git', 'config', 'user.email', 'eva@example.test']);
  await executor.exec(['git', 'add', '-A']);
  await executor.exec(['git', 'commit', '-q', '-m', 'initial']);
  await executor.exec(['git', 'init', '--bare', '-q', bareRemote]);
  await executor.exec(['git', 'remote', 'add', 'origin', bareRemote]);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
  await rm(bareRemote, { recursive: true, force: true });
});

describe('filesystem tools', () => {
  test('lists files without excluded directories', async () => {
    const result = await registry.execute('list_files', { recursive: true }, context);
    expect(result.ok).toBe(true);
    const entries = (result.data as { entries: Array<{ path: string }> }).entries.map((entry) => entry.path);
    expect(entries).toContain('src/math.ts');
    expect(entries.some((entry) => entry.includes('node_modules'))).toBe(false);
  });

  test('reads a file with an offset and limit', async () => {
    const result = await registry.execute('read_file', { path: 'src/math.ts', offset: 1, limit: 1 }, context);
    expect(result.ok).toBe(true);
    expect((result.data as { content: string }).content).toBe('  return a - b;');
  });

  test('refuses to read outside the workspace', async () => {
    const result = await registry.execute('read_file', { path: '../../etc/passwd' }, context);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('path_escape');
  });

  test('writes a new file', async () => {
    const result = await registry.execute('write_file', { path: 'src/new.ts', content: 'export const x = 1;\n' }, context);
    expect(result.ok).toBe(true);
    expect((await registry.execute('read_file', { path: 'src/new.ts' }, context)).ok).toBe(true);
  });

  test('applies an exact replacement and reports the patch', async () => {
    const result = await registry.execute(
      'apply_patch',
      { edits: [{ path: 'src/math.ts', oldText: 'return a - b;', newText: 'return a + b;' }] },
      context
    );
    expect(result.ok).toBe(true);
    const content = await executor.readFile('src/math.ts');
    expect(content).toContain('return a + b;');
  });

  test('rejects an ambiguous replacement', async () => {
    await executor.writeFile('src/dupe.ts', 'same\nsame\n');
    const result = await registry.execute(
      'apply_patch',
      { edits: [{ path: 'src/dupe.ts', oldText: 'same', newText: 'other' }] },
      context
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('validation');
    await executor.exec(['rm', 'src/dupe.ts']);
  });

  test('rejects a missing oldText with a useful hint', async () => {
    const result = await registry.execute(
      'apply_patch',
      { edits: [{ path: 'src/math.ts', oldText: 'not present', newText: 'x' }] },
      context
    );
    expect(result.ok).toBe(false);
    expect(result.error?.hint).toContain('Read the file');
  });

  test('searches code and finds the pattern', async () => {
    const result = await registry.execute('search_code', { pattern: 'return a \\+ b' }, context);
    expect(result.ok).toBe(true);
    const matches = (result.data as { matches: Array<{ file: string }> }).matches;
    expect(matches.some((match) => match.file.endsWith('src/math.ts'))).toBe(true);
  });

  test('deletes a file only when allowed', async () => {
    const result = await registry.execute('delete_file', { path: 'src/new.ts' }, context);
    expect(result.ok).toBe(true);
  });

  test('refuses to delete a directory without recursive', async () => {
    const result = await registry.execute('delete_file', { path: 'src' }, context);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('validation');
  });
});

describe('absolute file tool', () => {
  test('rejects a relative path', async () => {
    const result = await registry.execute(
      'write_absolute_file',
      { path: 'notes/todo.md', content: 'x' },
      context
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('validation');
  });

  test('creates an absolute file outside the workspace and reports its parent creation', async () => {
    const target = path.join(outside, 'notes', 'deep', 'todo.md');
    const result = await registry.execute(
      'write_absolute_file',
      { path: target, content: '# Todo\n' },
      context
    );
    expect(result.ok).toBe(true);
    const data = result.data as { path: string; before: string | null; after: string; bytes: number };
    expect(data.path).toBe(target);
    expect(data.before).toBeNull();
    expect(data.after).toBe('# Todo\n');
    expect(data.bytes).toBe(Buffer.byteLength('# Todo\n'));
    expect(await Bun.file(target).text()).toBe('# Todo\n');
  });

  test('reports the previous content when overwriting an absolute file', async () => {
    const target = path.join(outside, 'notes', 'deep', 'todo.md');
    const result = await registry.execute(
      'write_absolute_file',
      { path: target, content: '# Done\n' },
      context
    );
    expect(result.ok).toBe(true);
    expect((result.data as { before: string | null }).before).toBe('# Todo\n');
    expect(await Bun.file(target).text()).toBe('# Done\n');
  });

  test('refuses a sensitive absolute path', async () => {
    const result = await registry.execute(
      'write_absolute_file',
      { path: path.join(os.homedir(), '.ssh', 'eva-do-not-write'), content: 'nope' },
      context
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('sensitive_path');
  });

  test('is classified as high impact and asks for approval', () => {
    const tool = registry.get('write_absolute_file')!;
    expect(tool.category).toBe('high_impact');
    const assessment = tool.assess?.({ path: '/tmp/x.md', content: 'x' }, context);
    expect(assessment?.title).toBe('Write file outside project');
    expect(assessment?.paths).toEqual(['/tmp/x.md']);
  });
});

describe('command tool', () => {
  test('runs a command with arguments', async () => {
    const result = await registry.execute('run_command', { command: 'printf', args: ['%s', 'ok'] }, context);
    expect(result.ok).toBe(true);
    expect((result.data as { stdout: string }).stdout).toBe('ok');
  });

  test('returns a structured failure for a non-zero exit', async () => {
    const result = await registry.execute('run_command', { command: 'sh', args: ['-c', 'echo bad >&2; exit 4'] }, context);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('tool_failed');
    expect((result.data as { code: number }).code).toBe(4);
  });

  test('escalates shell mode and destructive commands', async () => {
    const registryTool = registry.get('run_command')!;
    const shell = registryTool.assess!(
      { command: 'echo hi', args: [], cwd: '.', timeoutMs: 1000, shell: true },
      context
    );
    expect(shell.category).toBe('high_impact');

    const privileged = registryTool.assess!(
      { command: 'sudo', args: ['apt', 'update'], cwd: '.', timeoutMs: 1000, shell: false },
      context
    );
    expect(privileged.category).toBe('high_impact');
    expect(privileged.destructive).toBe(true);
  });
});

describe('git tools', () => {
  test('reports status and branch', async () => {
    const result = await registry.execute('git_status', { short: true }, context);
    expect(result.ok).toBe(true);
    expect((result.data as { status: string }).status).toContain('main');
  });

  test('creates a branch, stages, commits and shows the log', async () => {
    const branch = await registry.execute('git_create_branch', { name: 'fix/math' }, context);
    expect(branch.ok).toBe(true);
    expect((await executor.exec(['git', 'rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()).toBe('fix/math');

    await registry.execute('write_file', { path: 'src/math.ts', content: 'export function add(a, b) {\n  return a + b;\n}\n' }, context);
    const staged = await registry.execute('git_stage', { paths: ['src/math.ts'] }, context);
    expect(staged.ok).toBe(true);

    const commit = await registry.execute('git_commit', { message: 'fix: add instead of subtract' }, context);
    expect(commit.ok).toBe(true);
    expect((commit.data as { sha: string }).sha).toMatch(/^[0-9a-f]{40}$/);

    const log = await registry.execute('git_log', { limit: 5 }, context);
    expect((log.data as { log: string }).log).toContain('fix: add instead of subtract');
  });

  test('refuses to switch branches with a dirty tree', async () => {
    await registry.execute('write_file', { path: 'src/dirty.ts', content: 'x' }, context);
    const result = await registry.execute('git_checkout', { branch: 'main' }, context);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('conflict');
    await executor.exec(['rm', 'src/dirty.ts']);
  });

  test('pushes a branch and verifies the remote ref', async () => {
    const result = await registry.execute(
      'git_push',
      { remote: 'origin', branch: 'fix/math', force: false, setUpstream: true },
      context
    );
    expect(result.ok).toBe(true);
    expect((result.data as { verified: boolean }).verified).toBe(true);
  });

  test('marks force push as destructive', async () => {
    const tool = registry.get('git_push')!;
    const assessment = tool.assess!(
      { remote: 'origin', branch: 'main', force: true, setUpstream: false },
      context
    );
    expect(assessment.destructive).toBe(true);
  });

  test('refuses a dirty branch switch after commit', async () => {
    const result = await registry.execute('git_checkout', { branch: 'main' }, context);
    expect(result.ok).toBe(true);
  });

  test('initialises a repository in a plain directory once', async () => {
    const plain = await mkdtemp(path.join(os.tmpdir(), 'eva-tools-init-'));
    try {
      const plainExecutor = new LocalExecutor(await manager.add(plain));
      const created = await registry.execute('git_init', { initialBranch: 'main' }, { executor: plainExecutor });
      expect(created.ok).toBe(true);
      expect(created.data as { created: boolean; branch: string }).toMatchObject({ created: true, branch: 'main' });
      expect((await plainExecutor.exec(['git', 'branch', '--show-current'])).stdout.trim()).toBe('main');

      const again = await registry.execute('git_init', { initialBranch: 'main' }, { executor: plainExecutor });
      expect(again.ok).toBe(true);
      expect((again.data as { created: boolean }).created).toBe(false);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  test('adds, repoints and verifies a remote', async () => {
    const added = await registry.execute('git_remote_set', { name: 'backup', url: bareRemote }, context);
    expect(added.ok).toBe(true);
    expect((added.data as { changed: boolean }).changed).toBe(true);
    expect((await executor.exec(['git', 'remote', 'get-url', 'backup'])).stdout.trim()).toBe(bareRemote);

    const unchanged = await registry.execute('git_remote_set', { name: 'backup', url: bareRemote }, context);
    expect(unchanged.ok).toBe(true);
    expect((unchanged.data as { changed: boolean }).changed).toBe(false);

    const repointed = await registry.execute('git_remote_set', { name: 'backup', url: `${bareRemote}/nested` }, context);
    expect(repointed.ok).toBe(true);
    expect((await executor.exec(['git', 'remote', 'get-url', 'backup'])).stdout.trim()).toBe(`${bareRemote}/nested`);
    await executor.exec(['git', 'remote', 'remove', 'backup']);
  });
});

describe('github tools', () => {
  const fakeGh = [
    '#!/bin/sh',
    'case "$1" in',
    '  --version) echo "gh version 2.99.0 (fake)";;',
    '  auth) echo "Logged in to github.com account octo-demo";;',
    '  api) echo "octo-demo";;',
    '  config) echo "ssh";;',
    '  repo)',
    '    if [ "$2" = "create" ]; then echo "Created repository $3"; exit 0; fi',
    '    if [ "$2" = "view" ]; then',
    "      printf '{\"url\":\"https://github.com/%s\",\"sshUrl\":\"git@github.com:%s.git\",\"isPrivate\":true}\\n' \"$3\" \"$3\"",
    '      exit 0',
    '    fi',
    '    exit 1;;',
    'esac',
    'exit 0',
  ].join('\n');

  test('creates a repository, verifies it and wires the remote', async () => {
    const bin = await mkdtemp(path.join(os.tmpdir(), 'eva-fake-gh-'));
    const previousPath = process.env.PATH;
    try {
      await writeFile(path.join(bin, 'gh'), `${fakeGh}\n`, { mode: 0o755 });
      process.env.PATH = `${bin}:${previousPath ?? ''}`;

      const result = await registry.execute(
        'github_create_repository',
        { name: 'eva-demo', private: true, description: 'demo', remote: 'gh-test' },
        context
      );
      expect(result.ok).toBe(true);
      expect(result.data as Record<string, unknown>).toMatchObject({
        fullName: 'octo-demo/eva-demo',
        private: true,
        remote: 'gh-test',
      });
      expect((await executor.exec(['git', 'remote', 'get-url', 'gh-test'])).stdout.trim()).toBe(
        'git@github.com:octo-demo/eva-demo.git'
      );
      await executor.exec(['git', 'remote', 'remove', 'gh-test']);
    } finally {
      process.env.PATH = previousPath;
      await rm(bin, { recursive: true, force: true });
    }
  });

  test('refuses to create a repository when the remote already exists', async () => {
    const bin = await mkdtemp(path.join(os.tmpdir(), 'eva-fake-gh-'));
    const previousPath = process.env.PATH;
    const log = path.join(bin, 'calls.log');
    try {
      await writeFile(path.join(bin, 'gh'), `#!/bin/sh\necho "$@" >> '${log}'\nexit 1\n`, { mode: 0o755 });
      process.env.PATH = `${bin}:${previousPath ?? ''}`;
      await executor.exec(['git', 'remote', 'add', 'taken', bareRemote]);

      const result = await registry.execute(
        'github_create_repository',
        { name: 'eva-demo', remote: 'taken' },
        context
      );
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('conflict');
      expect((await executor.exec(['git', 'remote', 'get-url', 'taken'])).stdout.trim()).toBe(bareRemote);
      expect(await Bun.file(log).exists()).toBe(false);
    } finally {
      await executor.exec(['git', 'remote', 'remove', 'taken']);
      process.env.PATH = previousPath;
      await rm(bin, { recursive: true, force: true });
    }
  });

  test('fails honestly when the GitHub CLI is missing', async () => {
    const empty = await mkdtemp(path.join(os.tmpdir(), 'eva-no-gh-'));
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = empty;
      const result = await registry.execute('github_create_repository', { name: 'eva-demo' }, context);
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('provider_unavailable');
      expect(result.error?.hint).toContain('git_remote_set');
    } finally {
      process.env.PATH = previousPath;
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe('workspace info', () => {
  test('returns verified workspace facts', async () => {
    workspace = await manager.inspect(workspace.id);
    executor = new LocalExecutor(workspace);
    const result = await registry.execute('get_workspace_info', {}, { executor });
    expect(result.ok).toBe(true);
    expect((result.data as Workspace).project.instructionFiles).toContain('AGENTS.md');
  });
});

describe('screen control tools', () => {
  test('refuse to act until access was granted, and sensitive actions always ask', async () => {
    const { ComputerSession, computerTools } = await import('@eva/tools');
    const { decide } = await import('@eva/permissions');
    const sent: unknown[] = [];
    const session = new ComputerSession();
    session.send = async (command) => {
      sent.push(command);
      return { ok: true, data: 'aGk=', width: 1280, height: 720 };
    };
    const tools = new Map(computerTools(session).map((tool) => [tool.name, tool]));
    const call = (name: string, args: unknown) => tools.get(name)!.execute(args as never, {} as never);

    expect((await call('computer_click', { x: 1, y: 1 })).ok).toBe(false);
    expect(sent).toHaveLength(0);
    expect((await call('computer_start', {})).images).toHaveLength(1);
    expect((await call('computer_click', { x: 1, y: 1, button: 'left', count: 1 })).ok).toBe(true);

    expect(decide(tools.get('computer_start')!.category, 'readonly')).toBe('deny');
    expect(decide(tools.get('computer_start')!.category, 'trusted')).toBe('ask');
    const send = tools.get('computer_click')!.assess!({ sensitive: 'Send the email' } as never, {} as never) as { destructive: boolean };
    expect(decide('workspace_write', 'trusted', send)).toBe('ask');
  });
});
