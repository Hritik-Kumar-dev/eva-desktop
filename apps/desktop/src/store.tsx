import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from 'react';
import type {
  AgentInfo,
  ConversationRecord,
  ProviderKind,
  TaskRecord,
  ProviderSummary,
  Workspace,
} from '@eva/shared';
import { isQuickChatWorkspace } from './workspaces.js';
import {
  isTauri,
  onEvaEvent,
  openExternal,
  pickDirectory,
  rpc,
  runtimeStatus,
} from './services/ipc.js';

import { initialState, reducer, type State, type Settings, type Nav, type WorkspaceRun } from './state.js';
export type { ActivityItem, FileChange, Nav } from './state.js';

interface Store {
  state: State;
  setNav: (nav: Nav) => void;
  clearMessages: () => void;
  startQuickChat: () => Promise<void>;
  openFile: (workspaceId: string, path: string) => void;
  dismiss: () => void;
  send: (content: string) => Promise<boolean>;
  cancel: () => Promise<void>;
  respondApproval: (approvalId: string, granted: boolean) => Promise<void>;
  acceptFileChange: (id: string) => void;
  rejectFileChange: (id: string) => Promise<void>;
  addWorkspace: () => Promise<Workspace | null>;
  selectWorkspace: (id: string) => Promise<void>;
  inspectWorkspace: (id: string) => Promise<void>;
  startThread: (
    projectWorkspaceId: string,
    input?: { name?: string; baseRef?: string }
  ) => Promise<Workspace | null>;
  openThread: (workspaceId: string) => Promise<void>;
  removeThread: (workspaceId: string, deleteBranch?: boolean) => Promise<void>;
  refreshThreads: () => Promise<void>;
  refreshProviders: () => Promise<void>;
  refreshAgents: (force?: boolean) => Promise<void>;
  configureAgent: (agentId: string, executable: string | null) => Promise<void>;
  saveProvider: (input: {
    id?: string;
    kind: ProviderKind;
    label: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  }) => Promise<ProviderSummary>;
  testProvider: (providerId: string, model?: string) => Promise<{ ok: boolean; message: string }>;
  discoverModels: (providerId: string) => Promise<string[]>;
  setRoles: (roles: Record<string, { providerId: string; model: string }>) => Promise<void>;
  removeProvider: (providerId: string) => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  selectAgent: (agentId: string) => Promise<void>;
  beginAuth: () => Promise<void>;
  cancelAuth: () => void;
  logout: () => Promise<void>;
  listRepositories: () => Promise<Array<{ fullName: string; private: boolean; defaultBranch: string }>>;
  installGitHubApp: () => Promise<void>;
  loadTask: (taskId: string) => Promise<void>;
  refreshTasks: () => Promise<void>;
  openConversation: (conversationId: string) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
}

const StoreContext = createContext<Store | undefined>(undefined);

export function AppProvider({ children }: { children: React.ReactNode }): JSX.Element {
  const [state, dispatch] = useReducer(reducer, { ...initialState, shellPresent: isTauri() });
  const sending = useRef(new Set<string>());
  const selectionVersion = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const setError = (error: unknown) => {
    dispatch({
      type: 'patch',
      patch: { error: error instanceof Error ? error.message : String(error) },
    });
  };

  const refreshProviders = useCallback(async () => {
    const result = await rpc('provider.list');
    dispatch({ type: 'patch', patch: { providers: result.providers } });
  }, []);

  const refreshTasks = useCallback(async () => {
    const result = await rpc('task.list', {});
    dispatch({ type: 'patch', patch: { tasks: result.tasks } });
  }, []);

  const refreshAgents = useCallback(async (force = false) => {
    const result = await rpc(force ? 'agent.refresh' : 'agent.list');
    dispatch({ type: 'patch', patch: { agents: result.agents } });
  }, []);

  const bootstrap = useCallback(async () => {
    try {
      let status = await runtimeStatus();
      for (let attempt = 0; !status.running && attempt < 40; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        status = await runtimeStatus();
      }
      if (!status.running) throw new Error(status.detail || 'The local runtime could not start. Restart Eva.');
      const [hello, workspaceList, providerList, taskList, conversationList, settings, auth, approvalList, agentList] =
        await Promise.all([
          rpc('runtime.hello'),
          rpc('workspace.list'),
          rpc('provider.list'),
          rpc('task.list', {}),
          rpc('conversation.list', {}),
          rpc('settings.get'),
          rpc('auth.status'),
          rpc('approval.list'),
          rpc('agent.list'),
        ]);

      // Without a model for the built-in agent, start on an installed CLI instead.
      if (settings.agentId === 'native' && !settings.roles.main) {
        const cli = agentList.agents.find((agent: AgentInfo) => agent.kind === 'external' && agent.installed);
        if (cli) {
          settings.agentId = cli.id;
          await rpc('settings.set', { patch: { agentId: cli.id } });
        }
      }
      const quickWorkspace = workspaceList.workspaces.find((workspace: Workspace) =>
        isQuickChatWorkspace(workspace, hello.dataDir)
      );
      const worktreeThreads = workspaceList.workspaces.filter(
        (workspace: Workspace) => workspace.worktree !== undefined
      );
      const projects = workspaceList.workspaces.filter(
        (workspace: Workspace) =>
          workspace.id !== quickWorkspace?.id && workspace.worktree === undefined
      );
      const requestedActive = settings.activeWorkspaceId ?? undefined;
      const activeWorkspaceId =
        requestedActive === quickWorkspace?.id ||
        worktreeThreads.some((workspace: Workspace) => workspace.id === requestedActive) ||
        projects.some((workspace: Workspace) => workspace.id === requestedActive)
          ? requestedActive
          : projects[0]?.id;

      const runs: Record<string, WorkspaceRun> = {};
      const taskWorkspaces: Record<string, string> = {};
      const taskConversations: Record<string, string> = {};
      for (const task of taskList.tasks as TaskRecord[]) {
        if (task.status !== 'running' && task.status !== 'waiting_approval') continue;
        runs[task.workspaceId] = { taskId: task.id, conversationId: task.conversationId,
          status: task.status === 'waiting_approval' ? 'waiting' : 'running' };
        taskWorkspaces[task.id] = task.workspaceId;
        taskConversations[task.id] = task.conversationId;
      }
      dispatch({
        type: 'patch',
        patch: {
          booting: false,
          status,
          runtime: hello,
          workspaces: projects,
          worktreeThreads,
          quickWorkspace,
          activeWorkspaceId,
          providers: providerList.providers,
          agents: agentList.agents,
          agentId: settings.agentId ?? 'native',
          tasks: taskList.tasks,
          conversations: conversationList.conversations,
          settings,
          auth: auth.authenticated ? auth : { authenticated: false },
          // Restore active tasks when the renderer reconnects to a live runtime.
          busy: false,
          runs, taskWorkspaces, taskConversations, conversationViews: {}, approvals: approvalList.approvals,
          conversationId: undefined, activeTaskId: undefined, messages: [], activity: [], fileChanges: [],
          streaming: '',
          runStatus: 'idle',
          runSummary: undefined,
          progress: undefined,
        },
      });

      const resumed = activeWorkspaceId ? await rpc('conversation.resume', { workspaceId: activeWorkspaceId }) : undefined;
      const firstConversation = runs[activeWorkspaceId ?? '']
        ? conversationList.conversations.find((conversation: ConversationRecord) => conversation.id === runs[activeWorkspaceId ?? '']?.conversationId)
        : resumed?.conversation;
      if (firstConversation) {
        const conversation = firstConversation;
        const result = await rpc('conversation.messages', { conversationId: conversation.id });
        dispatch({ type: 'select-conversation', workspaceId: conversation.workspaceId,
          conversationId: conversation.id, messages: result.messages,
          agentId: result.conversation?.agentId ?? conversation.agentId });
      }
    } catch (error) {
      dispatch({
        type: 'patch',
        patch: { booting: false, error: error instanceof Error ? error.message : String(error) },
      });
    }
  }, []);

  useEffect(() => {
    if (!isTauri()) {
      dispatch({
        type: 'patch',
        patch: {
          booting: false,
          error:
            'This window is running outside the Tauri shell, so the local runtime is unavailable. Start the app with `bun run desktop:tauri:dev`.',
        },
      });
      return;
    }

    let unlisten: (() => void) | undefined;
    let cancelled = false;

    void onEvaEvent((event) => {
      // High-frequency PTY frames are consumed by the terminal view directly;
      // replaying them through the app reducer would re-render the whole shell.
      if (event.type === 'agent.pty.output') return;
      dispatch({ type: 'event', event });
      if (event.type === 'voice.transcript') {
        if (!event.sent) {
          const key = `eva.chat.draft.${event.workspaceId}.${event.conversationId ?? 'new'}`;
          try { window.localStorage.setItem(key, event.text); } catch {}
          window.dispatchEvent(new CustomEvent('eva-voice-draft', { detail: { key, text: event.text } }));
        }
        void rpc('conversation.list', {}).then((list) => dispatch({ type: 'patch', patch: { conversations: list.conversations } }));
      }
      // A respawned sidecar loses its in-memory session and task state: resync.
      if (event.type === 'runtime.error' && event.code === 'runtime_restarted') {
        void bootstrap();
      }
    })
      .then((fn) => {
        if (cancelled) fn();
        else { unlisten = fn; void bootstrap(); }
      })
      .catch((error) => setError(error));

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [bootstrap]);

  // Keep the task list fresh while a task runs.
  useEffect(() => {
    if (!state.busy) return;
    const timer = setInterval(() => {
      void refreshTasks().catch(() => undefined);
    }, 4_000);
    return () => clearInterval(timer);
  }, [state.busy, refreshTasks]);

  const selectConversation = async (workspaceId: string, requestedConversationId?: string, latest = false) => {
    const version = ++selectionVersion.current;
    await rpc('workspace.select', { workspaceId });
    const run = stateRef.current.runs[workspaceId];
    const list = latest && !requestedConversationId && !run
      ? await rpc('conversation.resume', { workspaceId }) : undefined;
    const conversationId = requestedConversationId ?? run?.conversationId ?? list?.conversation?.id;
    const result = conversationId
      ? await rpc('conversation.messages', { conversationId })
      : { messages: [], conversation: undefined };
    if (version !== selectionVersion.current) return;
    dispatch({
      type: 'select-conversation',
      workspaceId,
      conversationId,
      messages: result.messages,
      agentId: result.conversation?.agentId ?? stateRef.current.settings?.agentId ?? 'native',
    });
  };

  const store = useMemo<Store>(
    () => ({
      state,
      setNav: (nav) => dispatch({ type: 'patch', patch: { nav } }),
      clearMessages: () => {
        selectionVersion.current++; dispatch({ type: 'reset-conversation' });
        const workspaceId = stateRef.current.activeWorkspaceId;
        if (workspaceId) void rpc('conversation.activate', { workspaceId, conversationId: null }).catch(setError);
      },
      startQuickChat: async () => {
        try {
          const workspace = await rpc('workspace.quickChat');
          dispatch({ type: 'patch', patch: { quickWorkspace: workspace } });
          await selectConversation(workspace.id);
        } catch (error) {
          setError(error);
        }
      },
      openFile: (workspaceId, path) => {
        dispatch({
          type: 'patch',
          patch: { nav: 'files', focusFile: { workspaceId, path, nonce: Date.now() } },
        });
      },
      dismiss: () => dispatch({ type: 'clear-error' }),

      send: async (content) => {
        const current = stateRef.current;
        const workspaceId = current.activeWorkspaceId;
        if (!workspaceId || !content.trim() || current.runs[workspaceId] || sending.current.has(workspaceId)) return false;
        sending.current.add(workspaceId);
        dispatch({ type: 'user-message', content });
        try {
          const result = await rpc('chat.send', {
            workspaceId,
            ...(current.conversationId ? { conversationId: current.conversationId } : {}),
            content,
            agentId: current.agentId,
          });
          // task.started owns task state; a late RPC reply must not overwrite a different chat.
          void refreshTasks().catch(() => undefined);
          void rpc('conversation.list', {})
            .then((list) => dispatch({ type: 'patch', patch: { conversations: list.conversations } }))
            .catch(() => undefined);
          return Boolean(result.taskId);
        } catch (error) {
          if (stateRef.current.activeWorkspaceId === workspaceId && stateRef.current.conversationId === current.conversationId) {
            dispatch({ type: 'patch', patch: { busy: false, runStatus: 'failed', progress: undefined,
              messages: current.messages, runSummary: error instanceof Error ? error.message : String(error) } });
          }
          setError(error);
          return false;
        } finally { sending.current.delete(workspaceId); }
      },

      cancel: async () => {
        const taskId = stateRef.current.activeTaskId;
        if (!taskId) return;
        try {
          await rpc('chat.cancel', { taskId });
        } catch (error) {
          setError(error);
        }
      },

      respondApproval: async (approvalId, granted) => {
        try {
          await rpc('approval.respond', { approvalId, granted });
        } catch (error) {
          setError(error);
        }
      },

      acceptFileChange: (id) => {
        dispatch({
          type: 'patch',
          patch: {
            fileChanges: stateRef.current.fileChanges.map((change) =>
              change.id === id ? { ...change, status: 'accepted' } : change
            ),
          },
        });
      },

      rejectFileChange: async (id) => {
        const change = stateRef.current.fileChanges.find((item) => item.id === id);
        if (!change) return;
        const workspaceId = stateRef.current.activeWorkspaceId;
        if (!workspaceId) return;
        try {
          await rpc('file.restore', { workspaceId, path: change.path, content: change.before, expectedContent: change.after });
          dispatch({
            type: 'patch',
            patch: {
              fileChanges: stateRef.current.fileChanges.map((item) =>
                item.id === id ? { ...item, status: 'rejected' } : item
              ),
            },
          });
        } catch (error) {
          setError(error);
        }
      },

      addWorkspace: async () => {
        try {
          const path = await pickDirectory();
          if (!path) return null;
          const workspace = await rpc('workspace.add', { path });
          dispatch({
            type: 'patch',
            patch: {
              workspaces: [workspace, ...stateRef.current.workspaces.filter((w) => w.id !== workspace.id)],

            },
          });
          await selectConversation(workspace.id);
          return workspace;
        } catch (error) {
          setError(error);
          return null;
        }
      },

      selectWorkspace: async (id) => {
        try { await selectConversation(id, undefined, true); } catch (error) { setError(error); }
      },

      startThread: async (projectWorkspaceId, input = {}) => {
        try {
          const result = await rpc('worktree.create', {
            workspaceId: projectWorkspaceId,
            ...(input.name?.trim() ? { name: input.name.trim() } : {}),
            ...(input.baseRef?.trim() ? { baseRef: input.baseRef.trim() } : {}),
          });
          const workspace: Workspace = result.workspace;
          dispatch({
            type: 'patch',
            patch: {
              worktreeThreads: [
                workspace,
                ...stateRef.current.worktreeThreads.filter((item) => item.id !== workspace.id),
              ],
              activeWorkspaceId: workspace.id,
              activeTaskId: undefined,
              conversationId: undefined,
              messages: [],
              streaming: '',
              activity: [],
              fileChanges: [],
              busy: false,
              nav: 'chat',
              runStatus: 'idle',
              runSummary: undefined,
              progress: undefined,
              focusFile: undefined,
            },
          });
          return workspace;
        } catch (error) {
          setError(error);
          return null;
        }
      },

      openThread: async (workspaceId) => {
        try { await selectConversation(workspaceId, undefined, true); } catch (error) { setError(error); }
      },

      removeThread: async (workspaceId, deleteBranch = false) => {
        try {
          const result = await rpc('worktree.remove', { workspaceId, deleteBranch });
          const remaining = stateRef.current.worktreeThreads.filter((item) => item.id !== workspaceId);
          const wasActive = stateRef.current.activeWorkspaceId === workspaceId;
          dispatch({
            type: 'patch',
            patch: {
              worktreeThreads: remaining,
              ...(wasActive
                ? {
                    activeWorkspaceId: result.parentId,
                    activeTaskId: undefined,
                    conversationId: undefined,
                    messages: [],
                    streaming: '',
                    activity: [],
                    fileChanges: [],
                    busy: false,
                    runStatus: 'idle' as const,
                    runSummary: undefined,
                    progress: undefined,
                  }
                : {}),
              notice: deleteBranch
                ? `Thread and branch ${result.branch} removed.`
                : `Thread removed. Branch ${result.branch} was kept.`,
            },
          });
          void refreshTasks().catch(() => undefined);
        } catch (error) {
          setError(error);
        }
      },

      refreshThreads: async () => {
        try {
          const result = await rpc('worktree.list', {});
          dispatch({ type: 'patch', patch: { worktreeThreads: result.threads } });
        } catch (error) {
          setError(error);
        }
      },

      inspectWorkspace: async (id) => {
        try {
          const workspace = await rpc('workspace.inspect', { workspaceId: id });
          dispatch({
            type: 'patch',
            patch: {
              workspaces: stateRef.current.workspaces.map((item) =>
                item.id === workspace.id ? workspace : item
              ),
            },
          });
        } catch (error) {
          setError(error);
        }
      },

      refreshProviders,
      refreshAgents,
      configureAgent: async (agentId, executable) => {
        const result = await rpc('agent.configure', { agentId, executable });
        dispatch({ type: 'patch', patch: { agents: result.agents } });
      },

      saveProvider: async (input) => {
        const provider = await rpc('provider.upsert', {
          ...(input.id ? { id: input.id } : {}),
          kind: input.kind,
          label: input.label,
          ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
          ...(input.apiKey ? { apiKey: input.apiKey } : {}),
          ...(input.model ? { models: [input.model] } : {}),
        });
        await refreshProviders();
        return provider;
      },

      testProvider: async (providerId, model) =>
        rpc('provider.test', { providerId, ...(model ? { model } : {}) }),

      discoverModels: async (providerId) => {
        const result = await rpc('provider.models', { providerId });
        await refreshProviders();
        return result.models;
      },

      setRoles: async (roles) => {
        await rpc('provider.setRoles', { roles });
        await refreshProviders();
        dispatch({
          type: 'patch',
          patch: { settings: { ...(stateRef.current.settings as Settings), roles } },
        });
      },

      removeProvider: async (providerId) => {
        await rpc('provider.remove', { providerId });
        await refreshProviders();
        const settings = await rpc('settings.get');
        dispatch({ type: 'patch', patch: { settings } });
      },

      updateSettings: async (patch) => {
        await rpc('settings.set', { patch });
        dispatch({
          type: 'patch',
          patch: {
            settings: { ...(stateRef.current.settings as Settings), ...patch },
            ...(patch.agentId && !stateRef.current.conversationId ? { agentId: patch.agentId } : {}),
          },
        });
      },

      selectAgent: async (agentId) => {
        const current = stateRef.current;
        if (current.conversationId) {
          const result = await rpc('conversation.setAgent', {
            conversationId: current.conversationId,
            agentId,
          });
          const latest = stateRef.current;
          if (latest.conversationId !== current.conversationId) return;
          dispatch({
            type: 'patch',
            patch: {
              agentId,
              conversations: latest.conversations.map((conversation) =>
                conversation.id === current.conversationId ? result.conversation : conversation
              ),
            },
          });
          return;
        }
        await rpc('settings.set', { patch: { agentId } });
        dispatch({
          type: 'patch',
          patch: {
            agentId,
            settings: { ...(stateRef.current.settings as Settings), agentId },
          },
        });
      },

      beginAuth: async () => {
        dispatch({ type: 'patch', patch: { authBusy: true, error: undefined } });
        try {
          const result = await rpc('auth.begin');
          // A broken default browser must not leave the sign-in button spinning forever.
          await Promise.race([
            openExternal(result.url),
            new Promise<void>((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error(
                      'Could not open a browser for GitHub sign-in. Check your default browser, then try again.'
                    )
                  ),
                15_000
              )
            ),
          ]);
        } catch (error) {
          dispatch({ type: 'patch', patch: { authBusy: false } });
          setError(error);
        }
      },

      cancelAuth: () => {
        dispatch({ type: 'patch', patch: { authBusy: false } });
      },

      logout: async () => {
        try {
          await rpc('auth.logout');
          dispatch({ type: 'patch', patch: { auth: { authenticated: false } } });
        } catch (error) {
          setError(error);
        }
      },

      listRepositories: async () => {
        const result = await rpc('github.repositories', {});
        return result.repositories;
      },

      installGitHubApp: async () => {
        try {
          const result = await rpc('github.install');
          await openExternal(result.url);
        } catch (error) {
          setError(error);
        }
      },

      loadTask: async (taskId) => {
        try {
          await rpc('task.get', { taskId });
          dispatch({ type: 'patch', patch: { activeTaskId: taskId } });
        } catch (error) {
          setError(error);
        }
      },

      refreshTasks,

      openConversation: async (conversationId) => {
        try {
          const conversation = stateRef.current.conversations.find((item) => item.id === conversationId);
          if (!conversation) throw new Error('Conversation not found. Reopen the project to refresh its history.');
          await selectConversation(conversation.workspaceId, conversationId);
        } catch (error) { setError(error); }
      },

      deleteConversation: async (conversationId) => {
        try {
          await rpc('conversation.delete', { conversationId });
          const current = stateRef.current;
          const conversationViews = { ...current.conversationViews };
          delete conversationViews[conversationId];
          const wasOpen = current.conversationId === conversationId;
          dispatch({
            type: 'patch',
            patch: {
              conversations: current.conversations.filter((item) => item.id !== conversationId),
              conversationViews,
              notice: 'Chat deleted.',
            },
          });
          if (wasOpen) {
            const workspaceId = current.activeWorkspaceId;
            if (workspaceId) await selectConversation(workspaceId, undefined, true);
            else dispatch({ type: 'reset-conversation' });
          }
          void refreshTasks().catch(() => undefined);
        } catch (error) {
          setError(error);
        }
      },
    }),
    [state, refreshProviders, refreshTasks]
  );

  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useApp(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error('useApp must be used inside AppProvider');
  return store;
}
