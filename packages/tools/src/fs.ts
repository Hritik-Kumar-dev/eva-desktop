// Filesystem tools. All access goes through the workspace executor, which
// resolves real paths and refuses escapes before any I/O happens.

import path from 'node:path';
import { z } from 'zod';
import type { BoundarySuccess } from '@eva/permissions';
import {
  fail,
  ok,
  type ToolDefinition,
  type ToolContext,
  type ToolResult,
  type WorkspaceExecutor,
} from './types.js';

const MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_IGNORED = new Set(['node_modules', '.git', 'dist', 'target', '.turbo', 'coverage', '.next']);

async function assertFile(
  executor: WorkspaceExecutor,
  requested: string
): Promise<{ error: ToolResult } | { resolved: BoundarySuccess }> {
  const resolved = await executor.resolve(requested);
  if (!resolved.ok) return { error: fail(resolved.code, resolved.reason) };
  const stat = await executor.stat(resolved.relativePath);
  if (!stat.isFile) {
    return { error: fail('validation', `Not a file: ${requested}`) };
  }
  return { resolved };
}

export const listFilesTool: ToolDefinition<{
  path: string;
  recursive: boolean;
  includeHidden: boolean;
  maxEntries: number;
}> = {
  name: 'list_files',
  description:
    'List files and directories inside the workspace. Paths are relative to the workspace root.',
  category: 'read',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative directory (default ".")' },
      recursive: { type: 'boolean', description: 'Walk subdirectories (default false)' },
      includeHidden: { type: 'boolean', description: 'Include dotfiles (default false)' },
      maxEntries: { type: 'number', description: 'Maximum entries to return (default 200)' },
    },
    required: [],
  },
  schema: z.object({
    path: z.string().default('.'),
    recursive: z.boolean().default(false),
    includeHidden: z.boolean().default(false),
    maxEntries: z.number().int().min(1).max(2000).default(200),
  }),
  execute: async (args, context) => {
    const resolved = await context.executor.resolve(args.path);
    if (!resolved.ok) return fail(resolved.code, resolved.reason);

    const stat = await context.executor.stat(resolved.relativePath);
    if (stat.isFile) {
      return ok(resolved.relativePath, { entries: [{ path: resolved.relativePath, type: 'file' }] });
    }

    const entries: Array<{ path: string; type: 'file' | 'dir' | 'symlink' }> = [];
    const walk = async (relative: string, depth: number): Promise<void> => {
      if (entries.length >= args.maxEntries) return;
      const listing = await context.executor.readdir(relative);
      for (const child of listing) {
        if (entries.length >= args.maxEntries) return;
        if (!args.includeHidden && child.name.startsWith('.')) continue;
        if (child.isDirectory && DEFAULT_IGNORED.has(child.name) && depth > 0) continue;
        const childRelative = relative === '.' ? child.name : `${relative}/${child.name}`;
        entries.push({
          path: childRelative,
          type: child.isSymbolicLink ? 'symlink' : child.isDirectory ? 'dir' : 'file',
        });
        if (args.recursive && child.isDirectory) await walk(childRelative, depth + 1);
      }
    };

    await walk(resolved.relativePath, 0);
    const truncated = entries.length >= args.maxEntries;
    return ok(
      `${entries.length}${truncated ? '+' : ''} entries in ${resolved.relativePath}`,
      { entries, truncated },
      entries.map((entry) => `${entry.type === 'dir' ? 'd' : entry.type === 'symlink' ? 'l' : '-'} ${entry.path}`).join('\n')
    );
  },
};

export const readFileTool: ToolDefinition<{
  path: string;
  offset: number;
  limit: number;
}> = {
  name: 'read_file',
  description: 'Read a file from the workspace, optionally a line range.',
  category: 'read',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path' },
      offset: { type: 'number', description: '0-based first line (default 0)' },
      limit: { type: 'number', description: 'Maximum lines (default 400)' },
    },
    required: ['path'],
  },
  schema: z.object({
    path: z.string().min(1),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(4000).default(400),
  }),
  execute: async (args, context): Promise<ToolResult> => {
    const checked = await assertFile(context.executor, args.path);
    if ('error' in checked) return checked.error;

    const content = await context.executor.readFile(args.path, MAX_READ_BYTES);
    const lines = content.split('\n');
    const slice = lines.slice(args.offset, args.offset + args.limit);
    const truncated = args.offset + args.limit < lines.length || content.length >= MAX_READ_BYTES;
    return ok(
      `Read ${checked.resolved.relativePath} (${slice.length} lines)`,
      {
        path: checked.resolved.relativePath,
        content: slice.join('\n'),
        totalLines: lines.length,
        truncated,
      },
      slice.join('\n')
    );
  },
};

export const searchCodeTool: ToolDefinition<{
  pattern: string;
  path: string;
  filePattern?: string;
  caseSensitive: boolean;
  maxResults: number;
}> = {
  name: 'search_code',
  description:
    'Search file contents with a regular expression. Uses ripgrep when available, otherwise a bounded directory walk.',
  category: 'read',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression' },
      path: { type: 'string', description: 'Relative directory (default ".")' },
      filePattern: { type: 'string', description: 'Glob filter, e.g. "*.ts"' },
      caseSensitive: { type: 'boolean', description: 'Case sensitive (default false)' },
      maxResults: { type: 'number', description: 'Maximum matches (default 80)' },
    },
    required: ['pattern'],
  },
  schema: z.object({
    pattern: z.string().min(1).max(500),
    path: z.string().default('.'),
    filePattern: z.string().max(200).optional(),
    caseSensitive: z.boolean().default(false),
    maxResults: z.number().int().min(1).max(500).default(80),
  }),
  execute: async (args, context) => {
    const resolved = await context.executor.resolve(args.path);
    if (!resolved.ok) return fail(resolved.code, resolved.reason);

    const rgArgs = [
      '--line-number',
      '--no-heading',
      '--color',
      'never',
      '--max-count',
      String(args.maxResults),
    ];
    if (!args.caseSensitive) rgArgs.push('-i');
    if (args.filePattern) rgArgs.push('-g', args.filePattern);
    rgArgs.push('--', args.pattern, '.');

    const rg = await context.executor.exec(['rg', ...rgArgs], {
      cwd: resolved.relativePath,
      timeoutMs: 20_000,
      signal: context.signal,
    });

    if (rg.code === 0 || rg.code === 1) {
      const matches = rg.stdout
        .split('\n')
        .filter(Boolean)
        .slice(0, args.maxResults)
        .map((line) => {
          const match = line.match(/^(.+?):(\d+):(.*)$/);
          return match
            ? { file: match[1]!.replace(/^\.\//, ''), line: Number(match[2]), content: match[3]! }
            : { file: '', line: 0, content: line };
        });
      return ok(
        `${matches.length} match(es) for /${args.pattern}/`,
        { matches, engine: 'ripgrep' },
        matches.map((m) => `${m.file}:${m.line}: ${m.content.trim()}`).join('\n')
      );
    }

    // ripgrep missing (or failed): bounded fallback walk.
    let regex: RegExp;
    try {
      regex = new RegExp(args.pattern, args.caseSensitive ? '' : 'i');
    } catch {
      return fail('validation', `Invalid regular expression: ${args.pattern}`);
    }

    const matches: Array<{ file: string; line: number; content: string }> = [];
    const filesSeen: string[] = [];
    const walk = async (relative: string, depth: number): Promise<void> => {
      if (matches.length >= args.maxResults || filesSeen.length > 1500 || depth > 12) return;
      const listing = await context.executor.readdir(relative);
      for (const child of listing) {
        if (matches.length >= args.maxResults) return;
        if (child.name.startsWith('.') || (child.isDirectory && DEFAULT_IGNORED.has(child.name))) continue;
        const childRelative = relative === '.' ? child.name : `${relative}/${child.name}`;
        if (child.isDirectory) {
          await walk(childRelative, depth + 1);
          continue;
        }
        filesSeen.push(childRelative);
        if (args.filePattern) {
          const glob = args.filePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
          if (!new RegExp(`^${glob}$`).test(path.basename(childRelative))) continue;
        }
        let content: string;
        try {
          content = await context.executor.readFile(childRelative, 256 * 1024);
        } catch {
          continue;
        }
        if (content.includes('\0')) continue;
        content.split('\n').forEach((text, index) => {
          if (matches.length < args.maxResults && regex.test(text)) {
            matches.push({ file: childRelative, line: index + 1, content: text });
          }
          regex.lastIndex = 0;
        });
      }
    };
    await walk(resolved.relativePath, 0);
    return ok(
      `${matches.length} match(es) for /${args.pattern}/`,
      { matches, engine: 'walk' },
      matches.map((m) => `${m.file}:${m.line}: ${m.content.trim()}`).join('\n')
    );
  },
};

export const writeFileTool: ToolDefinition<{ path: string; content: string }> = {
  name: 'write_file',
  description: 'Create or overwrite a file in the workspace. Parent directories are created.',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path' },
      content: { type: 'string', description: 'Full file content' },
    },
    required: ['path', 'content'],
  },
  schema: z.object({ path: z.string().min(1), content: z.string().max(2_000_000) }),
  execute: async (args, context) => {
    let before: string | null = null;
    try {
      before = await context.executor.readFile(args.path, MAX_READ_BYTES);
    } catch {
      before = null;
    }
    const result = await context.executor.writeFile(args.path, args.content);
    return ok(`Wrote ${result.relativePath} (${result.bytes} bytes)`, {
      ...result,
      before,
      after: args.content,
    });
  },
  assess: (args) => ({
    title: 'Write file',
    preview: `${args.path} (${Buffer.byteLength(args.content, 'utf8')} bytes)`,
    paths: [args.path],
    reason: 'Creates or overwrites a file in the workspace',
  }),
};

export const writeAbsoluteFileTool: ToolDefinition<{ path: string; content: string }> = {
  name: 'write_absolute_file',
  description:
    'Create or overwrite a file at an explicit absolute path outside the active project. Use only when the user names that path and wants a file there. Parent directories are created. This action always requires approval.',
  category: 'high_impact',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute file path, e.g. /home/user/notes/todo.md' },
      content: { type: 'string', description: 'Full file content' },
    },
    required: ['path', 'content'],
  },
  schema: z.object({ path: z.string().min(1), content: z.string().max(2_000_000) }),
  execute: async (args, context) => {
    if (!path.isAbsolute(args.path)) {
      return fail('validation', 'write_absolute_file requires an absolute path');
    }
    let before: string | null = null;
    try {
      before = await context.executor.readAbsoluteFile(args.path, MAX_READ_BYTES);
    } catch {
      before = null;
    }
    const result = await context.executor.writeAbsoluteFile(args.path, args.content);
    return ok(`Wrote ${result.absolutePath} (${result.bytes} bytes)`, {
      path: result.absolutePath,
      before,
      after: args.content,
      bytes: result.bytes,
    });
  },
  assess: (args) => ({
    title: 'Write file outside project',
    preview: `${args.path} (${Buffer.byteLength(args.content, 'utf8')} bytes)`,
    paths: [args.path],
    reason: 'The user asked EVA to create or overwrite a file outside the active project',
  }),
};

export const applyPatchTool: ToolDefinition<{
  edits: Array<{ path: string; oldText: string; newText: string; replaceAll: boolean }>;
}> = {
  name: 'apply_patch',
  description:
    'Apply exact-text replacements to one or more files. Each oldText must match exactly once unless replaceAll is true. Prefer this over rewriting whole files.',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      edits: {
        type: 'array',
        description: 'Ordered replacements',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            oldText: { type: 'string', description: 'Exact text to replace' },
            newText: { type: 'string', description: 'Replacement text' },
            replaceAll: { type: 'boolean', description: 'Replace every occurrence' },
          },
          required: ['path', 'oldText', 'newText'],
        },
      },
    },
    required: ['edits'],
  },
  schema: z.object({
    edits: z
      .array(
        z.object({
          path: z.string().min(1),
          oldText: z.string().min(1),
          newText: z.string(),
          replaceAll: z.boolean().default(false),
        })
      )
      .min(1)
      .max(50),
  }),
  execute: async (args, context): Promise<ToolResult> => {
    const changed: Array<{ path: string; replacements: number; before: string; after: string }> = [];

    for (const edit of args.edits) {
      const checked = await assertFile(context.executor, edit.path);
      if ('error' in checked) return checked.error;

      const content = await context.executor.readFile(edit.path, MAX_READ_BYTES);
      const occurrences = countOccurrences(content, edit.oldText);

      if (occurrences === 0) {
        return fail(
          'validation',
          `oldText was not found in ${checked.resolved.relativePath}`,
          'Read the file first and copy the exact text, including whitespace.'
        );
      }
      if (occurrences > 1 && !edit.replaceAll) {
        return fail(
          'validation',
          `oldText matches ${occurrences} times in ${checked.resolved.relativePath}`,
          'Include more surrounding context, or set replaceAll.'
        );
      }

      const next = edit.replaceAll
        ? content.split(edit.oldText).join(edit.newText)
        : content.replace(edit.oldText, edit.newText);

      await context.executor.writeFile(edit.path, next);
      changed.push({ path: checked.resolved.relativePath, replacements: occurrences, before: content, after: next });
    }

    return ok(
      `Patched ${changed.length} file(s)`,
      { changed },
      changed.map((entry) => `${entry.path} (${entry.replacements} replacement(s))`).join('\n')
    );
  },
  assess: (args) => ({
    title: 'Patch files',
    preview: args.edits.map((edit) => edit.path).join(', '),
    paths: args.edits.map((edit) => edit.path),
    reason: 'Edits source files in the workspace',
  }),
};

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  for (;;) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count++;
    index = found + needle.length;
  }
  return count;
}

export const deleteFileTool: ToolDefinition<{ path: string; recursive: boolean }> = {
  name: 'delete_file',
  description: 'Delete a file or directory inside the workspace. Directories require recursive.',
  category: 'high_impact',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative path' },
      recursive: { type: 'boolean', description: 'Delete a directory and its contents' },
    },
    required: ['path'],
  },
  schema: z.object({ path: z.string().min(1), recursive: z.boolean().default(false) }),
  execute: async (args, context) => {
    const resolved = await context.executor.resolve(args.path);
    if (!resolved.ok) return fail(resolved.code, resolved.reason);
    if (resolved.relativePath === '.') {
      return fail('validation', 'Refusing to delete the workspace root');
    }

    const stat = await context.executor.stat(resolved.relativePath);
    if (stat.isDirectory && !args.recursive) {
      return fail('validation', `${resolved.relativePath} is a directory; set recursive to delete it`);
    }

    let before: string | null = null;
    if (stat.isFile) {
      try {
        before = await context.executor.readFile(resolved.relativePath, MAX_READ_BYTES);
      } catch {
        before = null;
      }
    }

    await context.executor.remove(resolved.relativePath, args.recursive);
    return ok(`Deleted ${resolved.relativePath}`, { path: resolved.relativePath, before, after: null });
  },
  assess: (args) => ({
    title: 'Delete',
    preview: args.path,
    paths: [args.path],
    reason: 'Deletion cannot be undone by Eva',
  }),
};

export const workspaceInfoTool: ToolDefinition<Record<string, never>> = {
  name: 'get_workspace_info',
  description:
    'Get workspace facts: git branch and status, languages, package managers, test/build commands, instruction files.',
  category: 'read',
  parameters: { type: 'object', properties: {}, required: [] },
  schema: z.object({}).strict(),
  execute: async (_args, context) => {
    const workspace = context.executor.workspace;
    const preview = [
      `root: ${workspace.root}`,
      `git: ${workspace.git.isRepository ? `${workspace.git.branch ?? 'detached'}${workspace.git.hasUncommittedChanges ? ' (dirty)' : ''}` : 'not a repository'}`,
      `project: ${workspace.project.projectTypes.join(', ') || 'unknown'}`,
      `tests: ${workspace.project.testCommands.join(' | ') || 'none detected'}`,
    ].join('\n');
    return ok(`Workspace ${workspace.name}`, workspace, preview);
  },
};

export function filesystemTools(): ToolDefinition[] {
  return [
    listFilesTool,
    readFileTool,
    searchCodeTool,
    writeFileTool,
    writeAbsoluteFileTool,
    applyPatchTool,
    deleteFileTool,
    workspaceInfoTool,
  ] as ToolDefinition[];
}
