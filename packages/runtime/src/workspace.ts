// Workspace registry and inspection. Detection is file-based and never runs
// project code, so opening a repository cannot execute it.

import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isSensitivePath } from '@eva/permissions';
import { EvaError, type GitInfo, type Workspace, type WorkspaceProjectInfo } from '@eva/shared';
import type { EvaDatabase } from '@eva/database';
import type { InstructionFile } from '@eva/agent';
import type { WorkspaceExecutor } from '@eva/tools';

const execFileAsync = promisify(execFile);

export async function runGit(root: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: root,
      timeout: 8_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

const INSTRUCTION_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
];

const ENTRY_CANDIDATES = [
  'src/index.ts',
  'src/main.ts',
  'src/main.tsx',
  'src/index.js',
  'index.js',
  'main.rs',
  'src/main.rs',
  'app.py',
  'main.py',
  'cmd/main.go',
  'main.go',
];

async function exists(root: string, relative: string): Promise<boolean> {
  try {
    await stat(path.join(root, relative));
    return true;
  } catch {
    return false;
  }
}

export async function detectProject(root: string): Promise<WorkspaceProjectInfo> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const names = new Set(entries.map((entry) => entry.name));
  const has = (name: string) => names.has(name);

  const languages: string[] = [];
  const packageManagers: string[] = [];
  const testCommands: string[] = [];
  const buildCommands: string[] = [];
  const projectTypes: string[] = [];

  const isNode = has('package.json');
  const isRust = has('Cargo.toml');
  const isPython = has('pyproject.toml') || has('requirements.txt') || has('setup.py');
  const isGo = has('go.mod');
  const isPhp = has('composer.json');
  const isRuby = has('Gemfile');
  const isJava = has('pom.xml') || has('build.gradle') || has('build.gradle.kts');
  const isCMake = has('CMakeLists.txt');

  if (isNode) {
    languages.push(has('tsconfig.json') ? 'TypeScript' : 'JavaScript');
    if (has('bun.lock') || has('bun.lockb')) packageManagers.push('bun');
    if (has('package-lock.json')) packageManagers.push('npm');
    if (has('pnpm-lock.yaml')) packageManagers.push('pnpm');
    if (has('yarn.lock')) packageManagers.push('yarn');
    if (packageManagers.length === 0) packageManagers.push('npm');

    const manager = packageManagers[0]!;
    testCommands.push(`${manager === 'bun' ? 'bun test' : manager === 'pnpm' ? 'pnpm test' : manager === 'yarn' ? 'yarn test' : 'npm test'}`);
    buildCommands.push(`${manager === 'bun' ? 'bun run build' : manager === 'pnpm' ? 'pnpm build' : manager === 'yarn' ? 'yarn build' : 'npm run build'}`);

    try {
      const pkg = JSON.parse(
        await Bun.file(path.join(root, 'package.json')).text()
      ) as { workspaces?: unknown; scripts?: Record<string, string> };
      if (pkg.workspaces) projectTypes.push('monorepo');
      if (pkg.scripts?.test) testCommands[0] = `${manager === 'npm' ? 'npm' : manager} run test`;
      if (pkg.scripts?.build) buildCommands[0] = `${manager === 'npm' ? 'npm' : manager} run build`;
    } catch {
      // malformed package.json is the project's problem, not Eva's
    }

    if (has('vite.config.ts') || has('vite.config.js') || has('next.config.js') || has('next.config.mjs')) {
      projectTypes.push('web');
    }
  }

  if (isRust) {
    languages.push('Rust');
    packageManagers.push('cargo');
    testCommands.push('cargo test');
    buildCommands.push('cargo build');
  }
  if (isPython) {
    languages.push('Python');
    packageManagers.push(has('uv.lock') ? 'uv' : has('poetry.lock') ? 'poetry' : 'pip');
    testCommands.push('python -m pytest');
    projectTypes.push('python');
  }
  if (isGo) {
    languages.push('Go');
    packageManagers.push('go');
    testCommands.push('go test ./...');
    buildCommands.push('go build ./...');
  }
  if (isPhp) {
    languages.push('PHP');
    packageManagers.push('composer');
    testCommands.push('composer test');
  }
  if (isRuby) {
    languages.push('Ruby');
    packageManagers.push('bundler');
    testCommands.push('bundle exec rspec');
  }
  if (isJava) {
    languages.push(has('build.gradle') || has('build.gradle.kts') ? 'Kotlin/Java' : 'Java');
    testCommands.push(has('pom.xml') ? 'mvn test' : './gradlew test');
  }
  if (isCMake) {
    languages.push('C/C++');
    buildCommands.push('cmake --build build');
  }
  if (has('Makefile')) {
    testCommands.push('make test');
    buildCommands.push('make');
  }
  if (has('src-tauri')) projectTypes.push('desktop');

  const instructionFiles: string[] = [];
  for (const candidate of INSTRUCTION_CANDIDATES) {
    if (await exists(root, candidate)) instructionFiles.push(candidate);
  }

  const entryPoints: string[] = [];
  for (const candidate of ENTRY_CANDIDATES) {
    if (await exists(root, candidate)) entryPoints.push(candidate);
  }

  if (projectTypes.length === 0) projectTypes.push(isNode || isPython || isRust ? 'application' : 'unknown');

  return {
    languages: [...new Set(languages)],
    packageManagers: [...new Set(packageManagers)],
    testCommands: [...new Set(testCommands)],
    buildCommands: [...new Set(buildCommands)],
    instructionFiles,
    entryPoints,
    projectTypes,
  };
}

export async function detectGit(root: string): Promise<GitInfo> {
  const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return { isRepository: false };

  const branch = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const remote = await runGit(root, ['remote', 'get-url', 'origin']);
  const status = await runGit(root, ['status', '--porcelain']);
  const counts = await runGit(root, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']);

  let ahead: number | undefined;
  let behind: number | undefined;
  if (counts) {
    const [behindRaw, aheadRaw] = counts.split(/\s+/);
    behind = Number(behindRaw);
    ahead = Number(aheadRaw);
    if (Number.isNaN(ahead)) ahead = undefined;
    if (Number.isNaN(behind)) behind = undefined;
  }

  return {
    isRepository: true,
    ...(branch && branch !== 'HEAD' ? { branch } : {}),
    ...(remote ? { remoteUrl: remote } : {}),
    hasUncommittedChanges: Boolean(status),
    ...(ahead !== undefined ? { ahead } : {}),
    ...(behind !== undefined ? { behind } : {}),
  };
}

export interface WorkspaceManagerOptions {
  db?: EvaDatabase;
  /** Parent directory for every parallel-thread worktree. */
  worktreesRoot?: string;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'thread';
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export class WorkspaceManager {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly db?: EvaDatabase;
  private readonly worktreesRoot: string;

  constructor(options: WorkspaceManagerOptions = {}) {
    this.db = options.db;
    this.worktreesRoot = options.worktreesRoot ?? path.join(os.tmpdir(), 'eva-worktrees');
  }

  /** Worktree threads, optionally scoped to the project they were branched from. */
  worktreeThreads(parentId?: string): Workspace[] {
    return this.list().filter(
      (workspace) =>
        workspace.worktree !== undefined &&
        (parentId === undefined || workspace.worktree.parentId === parentId)
    );
  }

  /** Same list with freshly detected git state, for live thread cards. */
  async inspectWorktreeThreads(parentId?: string): Promise<Workspace[]> {
    return Promise.all(
      this.worktreeThreads(parentId).map(async (thread) => ({
        ...thread,
        git: await detectGit(thread.root),
      }))
    );
  }

  hydrate(): void {
    for (const workspace of this.db?.listWorkspaces() ?? []) {
      this.workspaces.set(workspace.id, workspace);
    }
  }

  list(): Workspace[] {
    return [...this.workspaces.values()].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  }

  get(id: string): Workspace | undefined {
    return this.workspaces.get(id);
  }

  require(id: string): Workspace {
    const workspace = this.workspaces.get(id);
    if (!workspace) throw new EvaError('not_found', `Unknown workspace: ${id}`);
    return workspace;
  }

  async add(requestedPath: string, name?: string): Promise<Workspace> {
    let root: string;
    try {
      root = await realpath(requestedPath);
    } catch {
      throw new EvaError('invalid_path', `Directory does not exist: ${requestedPath}`);
    }

    const info = await stat(root);
    if (!info.isDirectory()) {
      throw new EvaError('invalid_path', `Not a directory: ${root}`);
    }
    if (path.parse(root).root === root || root === os.homedir()) {
      throw new EvaError(
        'workspace_denied',
        'Select a project directory, not the filesystem root or your home directory',
        { hint: 'Eva scopes all file and command access to the selected project folder.' }
      );
    }
    if (isSensitivePath(root)) {
      throw new EvaError('workspace_denied', 'That directory is protected');
    }

    const existing = this.list().find((workspace) => workspace.root === root);
    if (existing) {
      existing.lastOpenedAt = Date.now();
      this.persist(existing);
      return existing;
    }

    const git = await detectGit(root);
    const project = await detectProject(root);
    const workspace: Workspace = {
      id: randomUUID(),
      name: name?.trim() || path.basename(root) || root,
      root,
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
      git,
      project,
    };

    this.workspaces.set(workspace.id, workspace);
    this.persist(workspace);
    return workspace;
  }

  /**
   * Creates a new project folder at an absolute path, drops in a README,
   * initialises git, and registers it as a workspace. The folder must be new
   * or empty so an existing project is never overwritten.
   */
  async createProject(input: { path: string; name?: string; initGit?: boolean }): Promise<Workspace> {
    if (!path.isAbsolute(input.path)) {
      throw new EvaError('validation', 'New projects need an absolute path, for example /work/projects/my-app');
    }
    const target = path.resolve(input.path);
    if (path.parse(target).root === target || target === os.homedir()) {
      throw new EvaError('workspace_denied', 'Choose a project folder, not the filesystem root or your home directory');
    }
    if (isSensitivePath(target)) {
      throw new EvaError('workspace_denied', 'That directory is protected');
    }

    try {
      const info = await stat(target);
      if (!info.isDirectory()) throw new EvaError('invalid_path', `Not a directory: ${target}`);
      const entries = await readdir(target);
      if (entries.length > 0) {
        throw new EvaError('conflict', `Directory is not empty: ${target}`, {
          hint: 'Pick a new folder name, or open the existing folder as a project instead.',
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    await mkdir(target, { recursive: true });
    const name = input.name?.trim().slice(0, 120) || path.basename(target);
    const readme = path.join(target, 'README.md');
    if (!(await pathExists(readme))) {
      await writeFile(readme, `# ${name}\n\nCreated with Eva.\n`, 'utf8');
    }
    if (input.initGit !== false) {
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: target, timeout: 30_000, windowsHide: true })
        .catch(() => execFileAsync('git', ['init'], { cwd: target, timeout: 30_000, windowsHide: true })
          .catch(() => undefined));
    }

    return this.add(target, name);
  }

  async inspect(id: string): Promise<Workspace> {
    const workspace = this.require(id);
    const fresh: Workspace = {
      ...workspace,
      git: await detectGit(workspace.root),
      project: await detectProject(workspace.root),
      lastOpenedAt: Date.now(),
    };
    this.workspaces.set(id, fresh);
    this.persist(fresh);
    return fresh;
  }

  remove(id: string): void {
    this.workspaces.delete(id);
    this.db?.removeWorkspace(id);
  }

  /**
   * Creates an isolated git worktree on a new branch and registers it as a
   * workspace, so a thread can run the agent in parallel without touching the
   * project checkout or any other thread.
   */
  async createWorktree(
    parentId: string,
    input: { name?: string; baseRef?: string } = {}
  ): Promise<Workspace> {
    const parent = this.require(parentId);
    if (parent.worktree) {
      throw new EvaError('validation', 'Start a parallel thread from a project, not from another thread');
    }
    const git = await detectGit(parent.root);
    if (!git.isRepository) {
      throw new EvaError('validation', 'Parallel threads require a git repository');
    }

    const baseRef = input.baseRef?.trim() || git.branch || 'HEAD';
    const verified = await runGit(parent.root, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
    if (!verified) {
      throw new EvaError('validation', `Unknown base branch or ref: ${baseRef}`);
    }

    const label = input.name?.trim().slice(0, 60) || `Thread ${this.worktreeThreads(parent.id).length + 1}`;
    const slug = slugify(label);

    let branch = '';
    let target = '';
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const suffix = randomBytes(2).toString('hex');
      branch = `eva/${slug}-${suffix}`;
      target = path.join(this.worktreesRoot, parent.id, `${slug}-${suffix}`);
      const branchTaken = await runGit(parent.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      if (!branchTaken && !(await pathExists(target))) break;
    }

    await mkdir(path.join(this.worktreesRoot, parent.id), { recursive: true });
    try {
      await execFileAsync('git', ['worktree', 'add', '-b', branch, target, baseRef], {
        cwd: parent.root,
        timeout: 120_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim();
      throw new EvaError('tool_failed', detail || (error instanceof Error ? error.message : 'git worktree add failed'));
    }

    const root = await realpath(target);
    const workspace: Workspace = {
      id: randomUUID(),
      name: label,
      root,
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
      git: await detectGit(root),
      project: await detectProject(root),
      worktree: { parentId: parent.id, parentRoot: parent.root, branch, baseRef },
    };
    this.workspaces.set(workspace.id, workspace);
    this.persist(workspace);
    return workspace;
  }

  /** Removes a thread's worktree. The branch is kept unless explicitly deleted. */
  async removeWorktree(id: string, options: { deleteBranch?: boolean } = {}): Promise<{ parentId: string; branch: string }> {
    const workspace = this.require(id);
    const meta = workspace.worktree;
    if (!meta) throw new EvaError('validation', 'That workspace is not a parallel thread');

    try {
      await execFileAsync('git', ['worktree', 'remove', '--force', workspace.root], {
        cwd: meta.parentRoot,
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
    } catch {
      // A manually deleted folder leaves stale admin data; prune below.
      await execFileAsync('git', ['worktree', 'prune'], {
        cwd: meta.parentRoot,
        timeout: 60_000,
        windowsHide: true,
      }).catch(() => undefined);
    }

    const managedRoot = path.resolve(this.worktreesRoot) + path.sep;
    if (path.resolve(workspace.root).startsWith(managedRoot)) {
      await rm(workspace.root, { recursive: true, force: true }).catch(() => undefined);
    }

    if (options.deleteBranch) {
      await runGit(meta.parentRoot, ['branch', '-D', meta.branch]);
    }

    this.remove(id);
    return { parentId: meta.parentId, branch: meta.branch };
  }

  touch(id: string): Workspace {
    const workspace = this.require(id);
    workspace.lastOpenedAt = Date.now();
    this.persist(workspace);
    return workspace;
  }

  /** Reads project instruction files through the sandboxed executor. */
  async instructionFiles(workspace: Workspace, executor: WorkspaceExecutor): Promise<InstructionFile[]> {
    const files: InstructionFile[] = [];
    for (const candidate of workspace.project.instructionFiles) {
      try {
        const content = await executor.readFile(candidate, 64 * 1024);
        files.push({ path: candidate, content });
      } catch {
        // unreadable instructions are skipped rather than breaking the turn
      }
    }
    return files;
  }

  private persist(workspace: Workspace): void {
    this.db?.upsertWorkspace(workspace);
  }
}

export function parseGitHubRemote(remoteUrl?: string): { owner: string; repo: string } | undefined {
  if (!remoteUrl) return undefined;
  const cleaned = remoteUrl.trim().replace(/\.git$/, '').replace(/\/$/, '');
  const match =
    cleaned.match(/github\.com[:/]([^/]+)\/([^/]+)$/i) ??
    cleaned.match(/^([^/]+)\/([^/]+)$/);
  if (!match) return undefined;
  return { owner: match[1]!, repo: match[2]! };
}
