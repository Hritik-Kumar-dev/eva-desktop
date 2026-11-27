import type { Workspace } from '@eva/shared';

/** The runtime keeps a private scratch root for project-free conversations. */
export function isQuickChatWorkspace(workspace: Workspace | undefined, dataDir?: string): boolean {
  if (!workspace) return false;
  const root = workspace.root.replaceAll('\\', '/');
  if (dataDir) {
    const base = dataDir.replaceAll('\\', '/').replace(/\/+$/, '');
    if (root === `${base}/quick-chat`) return true;
  }
  return workspace.name === 'Quick chat' && root.endsWith('/quick-chat');
}
