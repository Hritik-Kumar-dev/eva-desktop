export interface FileEntry {
  path: string;
  name: string;
  type: 'file' | 'dir' | 'symlink';
}

export type GitEntryKind = 'M' | 'A' | 'D' | 'R' | 'C' | '?' | 'U';

export interface GitEntry {
  path: string;
  origPath?: string;
  index: string;
  worktree: string;
  staged: boolean;
  unstaged: boolean;
  kind: GitEntryKind;
}

export interface GitStatus {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  entries: GitEntry[];
  status?: string;
}

export interface DiffResponse {
  path?: string;
  staged: boolean;
  diff: string;
  binary: boolean;
}

export interface SelectedChange {
  path: string;
  staged: boolean;
  kind: GitEntryKind;
}

export type DiffMode = 'inline' | 'split';

export function statusLabel(kind: GitEntryKind): string {
  return kind;
}

const KIND_COLORS: Record<GitEntryKind, string> = {
  M: '#e2b93b',
  A: '#4ade80',
  D: '#f87171',
  R: '#6ea8fe',
  C: '#c084fc',
  '?': '#8b949e',
  U: '#c084fc',
};

export function statusColor(kind: GitEntryKind): string {
  return KIND_COLORS[kind];
}

export function parentDir(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '.' : path.slice(0, index);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function joinPath(dir: string, name: string): string {
  return dir === '.' ? name : `${dir}/${name}`;
}
