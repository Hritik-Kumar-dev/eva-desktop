// Central autonomy policy. Categories are decided per tool call, never by the
// model. Full access is an explicit user-selected opt-out from approval gates.

import type { ApprovalCategory, AutonomyPreset } from '@eva/shared';

export type PolicyDecision = 'allow' | 'ask' | 'deny';

export interface PolicyOptions {
  /** Commands that discard work, escalate privileges or are irreversible. */
  destructive?: boolean;
}

export const READ_TOOLS = new Set([
  'list_files',
  'read_file',
  'search_code',
  'get_workspace_info',
  'git_status',
  'git_diff',
  'git_log',
  'git_list_branches',
  'github_list_repositories',
  'github_pr_status',
]);

export const WORKSPACE_WRITE_TOOLS = new Set([
  'write_file',
  'apply_patch',
  'create_file',
  'rename_file',
  'run_command',
  'run_tests',
  'run_build',
  'git_init',
  'git_create_branch',
  'git_checkout',
  'git_stage',
  'git_commit',
  'git_worktree_create',
]);

export const EXTERNAL_TOOLS = new Set([
  'git_push',
  'git_remote_set',
  'github_create_pr',
  'github_create_repository',
]);

export const HIGH_IMPACT_TOOLS = new Set(['delete_file', 'install_dependencies', 'git_force_push']);

export function defaultPreset(): AutonomyPreset {
  return 'balanced';
}

export function decide(
  category: ApprovalCategory,
  preset: AutonomyPreset,
  options: PolicyOptions = {}
): PolicyDecision {
  if (preset === 'full-access') return 'allow';
  if (preset === 'readonly') {
    return category === 'read' ? 'allow' : 'deny';
  }

  if (category === 'read') return 'allow';

  // Other presets retain approval for irreversible or privileged actions.
  if (options.destructive) return 'ask';

  switch (preset) {
    case 'strict':
      return 'ask';
    case 'balanced':
      return category === 'workspace_write' ? 'allow' : 'ask';
    case 'trusted':
      return category === 'external' ? 'ask' : 'allow';
    default:
      return 'ask';
  }
}

export function isDestructiveCommand(argv: readonly string[]): boolean {
  const tokens = argv.map((token) => token.toLowerCase());
  const joined = tokens.join(' ');

  const privileged = new Set(['sudo', 'doas', 'pkexec', 'su']);
  if (tokens.some((token) => privileged.has(token))) return true;

  const system = new Set(['systemctl', 'service', 'mount', 'umount', 'mkfs', 'dd', 'fdisk', 'parted']);
  if (tokens.some((token) => system.has(token))) return true;

  const packageInstall = /^(apt|apt-get|dnf|yum|pacman|zypper|snap)$/;
  if (tokens[0] && packageInstall.test(tokens[0])) return true;

  if (tokens[0] === 'rm' && tokens.some((t) => t.startsWith('-') && /[rf]/.test(t))) return true;

  if (tokens[0] === 'git') {
    if (tokens.includes('push') && tokens.some((t) => t === '--force' || t === '-f' || t.startsWith('--force-with-lease'))) {
      return true;
    }
    if (tokens.includes('reset') && tokens.includes('--hard')) return true;
    if (tokens.includes('clean') && tokens.some((t) => t.startsWith('-') && /[fdx]/.test(t))) return true;
    if (tokens.includes('branch') && tokens.some((t) => t === '-D' || t === '-d')) return true;
    if (tokens.includes('remote') && ['add', 'remove', 'set-url', 'rm'].some((t) => tokens.includes(t))) {
      return true;
    }
  }

  // curl ... | sh style installs.
  if (/(^|\s)(curl|wget)(\s|$)/.test(joined) && /\|\s*(ba|z)?sh\b/.test(joined)) return true;

  // Writes to block devices or privileged locations.
  if (tokens.some((t) => t.startsWith('/dev/sd') || t.startsWith('/dev/nvme'))) return true;

  return false;
}

export function assessCommand(argv: readonly string[]):
  | { category: ApprovalCategory; destructive: boolean; reason: string }
  | undefined {
  if (argv.length === 0) return undefined;
  const destructive = isDestructiveCommand(argv);
  const tokens = argv.map((token) => token.toLowerCase());

  if (tokens[0] === 'git' && tokens.includes('push')) {
    return {
      category: 'external',
      destructive,
      reason: destructive
        ? 'Force-push rewrites remote history and requires explicit approval'
        : 'Pushing publishes commits to a remote repository',
    };
  }

  if (destructive) {
    return {
      category: 'high_impact',
      destructive: true,
      reason: 'Command is destructive, privileged or changes system/remote state',
    };
  }

  return undefined;
}
