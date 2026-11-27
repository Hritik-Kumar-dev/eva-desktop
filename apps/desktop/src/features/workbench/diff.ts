export interface DiffLine {
  type: 'context' | 'add' | 'del' | 'meta';
  text: string;
  raw: string;
  oldNo?: number;
  newNo?: number;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface SplitRow {
  left?: DiffLine;
  right?: DiffLine;
  /** A deletion paired with an addition: a modified block in side-by-side view. */
  modified?: boolean;
}

export interface DiffStat {
  additions: number;
  deletions: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseUnifiedDiff(text: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let oldNo = 0;
  let newNo = 0;

  for (const raw of text.split('\n')) {
    const match = HUNK_HEADER.exec(raw);
    if (match) {
      oldNo = Number(match[1] ?? 0);
      newNo = Number(match[3] ?? 0);
      current = {
        header: raw,
        oldStart: oldNo,
        oldCount: Number(match[2] ?? 1),
        newStart: newNo,
        newCount: Number(match[4] ?? 1),
        lines: [],
      };
      hunks.push(current);
      continue;
    }

    if (!current) continue;

    if (raw.startsWith('\\')) {
      current.lines.push({ type: 'meta', text: raw, raw });
      continue;
    }

    const prefix = raw[0];
    if (prefix === ' ') {
      current.lines.push({ type: 'context', text: raw.slice(1), raw, oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    } else if (prefix === '-') {
      current.lines.push({ type: 'del', text: raw.slice(1), raw, oldNo });
      oldNo += 1;
    } else if (prefix === '+') {
      current.lines.push({ type: 'add', text: raw.slice(1), raw, newNo });
      newNo += 1;
    }
  }

  return hunks;
}

/** Pair deletions with additions so modified blocks line up side by side. */
export function splitHunk(hunk: DiffHunk): SplitRow[] {
  const rows: SplitRow[] = [];
  let index = 0;

  while (index < hunk.lines.length) {
    const line = hunk.lines[index]!;

    if (line.type === 'context') {
      rows.push({ left: line, right: line });
      index += 1;
      continue;
    }

    if (line.type === 'meta') {
      rows.push({ left: line, right: line });
      index += 1;
      continue;
    }

    const deletions: DiffLine[] = [];
    while (index < hunk.lines.length && hunk.lines[index]!.type === 'del') {
      deletions.push(hunk.lines[index]!);
      index += 1;
    }

    const additions: DiffLine[] = [];
    while (index < hunk.lines.length && hunk.lines[index]!.type === 'add') {
      additions.push(hunk.lines[index]!);
      index += 1;
    }

    const modified = deletions.length > 0 && additions.length > 0;
    const count = Math.max(deletions.length, additions.length);
    for (let offset = 0; offset < count; offset += 1) {
      rows.push({
        ...(deletions[offset] ? { left: deletions[offset] } : {}),
        ...(additions[offset] ? { right: additions[offset] } : {}),
        ...(modified ? { modified: true } : {}),
      });
    }
  }

  return rows;
}

export function diffStat(hunks: DiffHunk[]): DiffStat {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'add') additions += 1;
      else if (line.type === 'del') deletions += 1;
    }
  }
  return { additions, deletions };
}

/**
 * Hunk staging rebuilds a single-file patch, so it is only safe for files that
 * exist in both the index and the working tree (plain modifications). Untracked,
 * added, deleted and renamed entries need whole-file staging instead.
 */
export function canStageHunks(kind: string): boolean {
  return kind === 'M';
}

/** Build a one-hunk patch that `git apply --cached` can consume. */
export function hunkPatch(path: string, hunk: DiffHunk): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    hunk.header,
    ...hunk.lines.map((line) => line.raw),
    '',
  ].join('\n');
}
