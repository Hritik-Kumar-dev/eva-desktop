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
  ApprovalView,
  AuthState,
  ConversationRecord,
  EvaEvent,
  ProviderKind,
  ProviderSummary,
  TaskRecord,
  Workspace,
} from '@eva/shared';
import type { ChatMessageRecord } from '@eva/shared';
import { isQuickChatWorkspace } from './workspaces.js';
import {
  isTauri,
  onEvaEvent,
  openExternal,
  pickDirectory,
  rpc,
  runtimeStatus,
  type RuntimeStatus,
} from './services/ipc.js';

export type Nav = 'chat' | 'projects' | 'github' | 'tasks' | 'settings' | 'changes' | 'files' | 'source-control' | 'pull-requests';

export interface ActivityItem {
  callId: string;
  name: string;
  category: string;
  status: 'running' | 'ok' | 'failed';
  detail?: string;
  durationMs?: number;
  output?: string;
  at: number;
}

export interface FileChange {
  id: string;
  taskId: string;
  path: string;
  operation: 'create' | 'update' | 'delete';
  before: string | null;
  after: string | null;
  diff: string;
  status: 'pending' | 'accepted' | 'rejected';
}

export interface Settings {
  autonomy: 'readonly' | 'strict' | 'balanced' | 'trusted';
  allowCloud: boolean;
  apiBaseUrl: string;
  activeWorkspaceId: string | null;
  roles: Record<string, { providerId: string; model: string }>;
  onboardingComplete: boolean;
}

interface State {
  nav: Nav;
  booting: boolean;
  error?: string;
  notice?: string;
  shellPresent: boolean;
  status?: RuntimeStatus;
  runtime?: { version: string; platform: string; dataDir: string };
  auth: AuthState;
  authBusy: boolean;
  workspaces: Workspace[];
  quickWorkspace?: Workspace;
  activeWorkspaceId?: string;
  focusFile?: { workspaceId: string; path: string; nonce: number };
  providers: ProviderSummary[];
  settings?: Settings;
  tasks: TaskRecord[];
  activeTaskId?: string;
  conversations: ConversationRecord[];
  conversationId?: string;
  messages: ChatMessageRecord[];
  streaming: string;
  busy: boolean;
  approvals: ApprovalView[];
  activity: ActivityItem[];
  fileChanges: FileChange[];
  runStatus: 'idle' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  runSummary?: string;
  progress?: string;
  model?: { model: string; providerId: string; reason: string };
}

const initialState: State = {
  nav: 'chat',
  booting: true,
  shellPresent: isTauri(),
  auth: { authenticated: false },
  authBusy: false,
  workspaces: [],
  providers: [],
  tasks: [],
  conversations: [],
  messages: [],
  streaming: '',
  busy: false,
  approvals: [],
  activity: [],
  fileChanges: [],
  runStatus: 'idle',
};

type Action =
  | { type: 'patch'; patch: Partial<State> }
  | { type: 'event'; event: EvaEvent }
  | { type: 'user-message'; content: string }
  | { type: 'clear-error' }
  | { type: 'reset-conversation' };

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'patch':
      return { ...state, ...action.patch };
    case 'clear-error':
      return { ...state, error: undefined, notice: undefined };
    case 'user-message':
      return {
        ...state,
        streaming: '',
        activity: [],
        busy: true,
        runStatus: 'running',
        runSummary: undefined,
        progress: 'Starting task',
        messages: [
          ...state.messages,
          {
            id: `local-${Date.now()}`,
            conversationId: state.conversationId ?? '',
            role: 'user',
            content: action.content,
            createdAt: Date.now(),
          },
        ],
      };
    case 'reset-conversation':
      return {
        ...state,
        conversationId: undefined,
        messages: [],
        streaming: '',
        activity: [],
        busy: false,
        runStatus: 'idle',
        runSummary: undefined,
        progress: undefined,
      };
    case 'event':
      return applyEvent(state, action.event);
    default:
      return state;
  }
}

function applyEvent(state: State, event: EvaEvent): State {
  switch (event.type) {
    case 'assistant.delta':
      return { ...state, streaming: state.streaming + event.text };
    case 'assistant.message':
      return {
        ...state,
        streaming: '',
        messages: [
          ...state.messages,
          {
            id: event.messageId,
            conversationId: event.conversationId,
            role: 'assistant',
            content: event.content,
            createdAt: Date.now(),
          },
        ],
      };
    case 'task.started':
      return {
        ...state,
        busy: true,
        activeTaskId: event.taskId,
        conversationId: event.conversationId,
        activity: [],
        fileChanges: [],
        streaming: '',
        runStatus: 'running',
        runSummary: undefined,
        progress: 'Preparing workspace',
      };
    case 'tool.started':
      return {
        ...state,
        progress: `Running ${event.name.replace(/_/g, ' ')}`,
        activity: [
          ...state.activity,
          {
            callId: event.callId,
            name: event.name,
            category: event.category,
            status: 'running',
            at: Date.now(),
          },
        ],
      };
    case 'tool.output':
      return {
        ...state,
        activity: state.activity.map((item) =>
          item.callId === event.callId
            ? {
                ...item,
                output: `${item.output ?? ''}${event.stream === 'stderr' ? '[stderr] ' : ''}${event.chunk}`.slice(-12_000),
              }
            : item
        ),
      };
    case 'tool.completed':
    case 'tool.failed':
      return {
        ...state,
        progress: `Finished ${event.name.replace(/_/g, ' ')}`,
        activity: state.activity.map((item) =>
          item.callId === event.callId
            ? {
                ...item,
                status: event.type === 'tool.completed' && event.ok ? 'ok' : 'failed',
                detail:
                  event.type === 'tool.completed'
                    ? event.preview
                    : `${event.code}: ${event.message}`,
                ...(event.type === 'tool.completed' ? { durationMs: event.durationMs } : {}),
              }
            : item
        ),
      };
    case 'model.selected':
      return {
        ...state,
        model: { model: event.model, providerId: event.providerId, reason: event.reason },
      };
    case 'approval.required':
      return {
        ...state,
        runStatus: 'waiting',
        progress: 'Waiting for approval',
        approvals: [...state.approvals.filter((a) => a.id !== event.approval.id), event.approval],
      };
    case 'approval.resolved':
      return {
        ...state,
        runStatus: 'running',
        progress: event.granted ? 'Approval granted' : 'Approval denied',
        approvals: state.approvals.filter((a) => a.id !== event.approvalId),
      };
    case 'task.completed':
    case 'task.failed':
    case 'task.cancelled':
      return {
        ...state,
        busy: false,
        streaming: '',
        runStatus:
          event.type === 'task.completed' ? 'completed' : event.type === 'task.failed' ? 'failed' : 'cancelled',
        runSummary:
          event.type === 'task.completed'
            ? event.summary
            : event.type === 'task.failed'
              ? event.message
              : 'Task cancelled',
        progress: undefined,
        approvals: state.approvals.filter((a) => a.taskId !== event.taskId),
        tasks: state.tasks.map((task) =>
          task.id === event.taskId
            ? {
                ...task,
                status:
                  event.type === 'task.completed'
                    ? event.verification?.verified === false
                      ? 'unverified'
                      : 'completed'
                    : event.type === 'task.failed'
                      ? 'failed'
                      : 'cancelled',
                ...(event.type === 'task.completed' ? { summary: event.summary } : {}),
                ...(event.type === 'task.failed' ? { error: event.message } : {}),
                updatedAt: Date.now(),
              }
            : task
        ),
      };
    case 'workspace.updated':
      if (isQuickChatWorkspace(event.workspace, state.runtime?.dataDir)) {
        return { ...state, quickWorkspace: event.workspace };
      }
      return {
        ...state,
        workspaces: [event.workspace, ...state.workspaces.filter((w) => w.id !== event.workspace.id)],
      };
    case 'auth.state':
      return { ...state, auth: event.state, authBusy: false };
    case 'github.connected':
      return {
        ...state,
        notice: 'GitHub App connected. Reload repositories to see the new installation.',
      };
    case 'runtime.error':
      return { ...state, error: event.message };
    case 'task.progress':
      return { ...state, progress: event.message };
    case 'file.changed':
      return {
        ...state,
        fileChanges: [
          ...state.fileChanges,
          {
            id: `${event.taskId}:${event.path}:${state.fileChanges.length}`,
            taskId: event.taskId,
            path: event.path,
            operation: event.operation,
            before: event.before,
            after: event.after,
            diff: event.diff,
            status: 'pending',
          },
        ],
      };
    default:
      return state;
  }
}

interface Store {
  state: State;
  setNav: (nav: Nav) => void;
  clearMessages: () => void;
  startQuickChat: () => Promise<void>;
  openFile: (workspaceId: string, path: string) => void;
  dismiss: () => void;
  send: (content: string) => Promise<void>;
  cancel: () => Promise<void>;
  respondApproval: (approvalId: string, granted: boolean) => Promise<void>;
  acceptFileChange: (id: string) => void;
  rejectFileChange: (id: string) => Promise<void>;
  addWorkspace: () => Promise<Workspace | null>;
  selectWorkspace: (id: string) => Promise<void>;
  inspectWorkspace: (id: string) => Promise<void>;
  refreshProviders: () => Promise<void>;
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
  beginAuth: () => Promise<void>;
  cancelAuth: () => void;
  logout: () => Promise<void>;
  listRepositories: () => Promise<Array<{ fullName: string; private: boolean; defaultBranch: string }>>;
  installGitHubApp: () => Promise<void>;
  loadTask: (taskId: string) => Promise<void>;
  refreshTasks: () => Promise<void>;
  openConversation: (conversationId: string) => Promise<void>;
}

const StoreContext = createContext<Store | undefined>(undefined);

export function AppProvider({ children }: { children: React.ReactNode }): JSX.Element {
  const [state, dispatch] = useReducer(reducer, initialState);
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
    const workspaceId = stateRef.current.activeWorkspaceId;
    const result = await rpc('task.list', workspaceId ? { workspaceId } : {});
    dispatch({ type: 'patch', patch: { tasks: result.tasks } });
  }, []);

  const bootstrap = useCallback(async () => {
    try {
      const status = await runtimeStatus();
      const [hello, workspaceList, providerList, taskList, conversationList, settings, auth] =
        await Promise.all([
          rpc('runtime.hello'),
          rpc('workspace.list'),
          rpc('provider.list'),
          rpc('task.list', {}),
          rpc('conversation.list', {}),
          rpc('settings.get'),
          rpc('auth.status'),
        ]);

      const quickWorkspace = workspaceList.workspaces.find((workspace: Workspace) =>
        isQuickChatWorkspace(workspace, hello.dataDir)
      );
      const projects = workspaceList.workspaces.filter(
        (workspace: Workspace) => workspace.id !== quickWorkspace?.id
      );
      const requestedActive = settings.activeWorkspaceId ?? undefined;
      const activeWorkspaceId =
        requestedActive === quickWorkspace?.id
          ? quickWorkspace.id
          : projects.some((workspace: Workspace) => workspace.id === requestedActive)
            ? requestedActive
            : projects[0]?.id;

      dispatch({
        type: 'patch',
        patch: {
          booting: false,
          status,
          runtime: hello,
          workspaces: projects,
          quickWorkspace,
          activeWorkspaceId,
          providers: providerList.providers,
          tasks: taskList.tasks,
          conversations: conversationList.conversations,
          settings,
          auth: auth.authenticated ? auth : { authenticated: false },
          // A restarted runtime has no in-flight task; never leave the UI spinning.
          busy: false,
          streaming: '',
          runStatus: 'idle',
          runSummary: undefined,
          progress: undefined,
        },
      });

      if (conversationList.conversations[0]) {
        const conversation = conversationList.conversations[0];
        const messages = await rpc('conversation.messages', { conversationId: conversation.id });
        dispatch({
          type: 'patch',
          patch: {
            conversationId: conversation.id,
            messages: messages.messages,
          },
        });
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
            'This window is running outside the Tauri shell, so the local runtime is unavailable. Start the app with `bun run desktop:tauri dev`.',
        },
      });
      return;
    }

    let unlisten: (() => void) | undefined;
    let cancelled = false;

    void onEvaEvent((event) => {
      dispatch({ type: 'event', event });
      // A respawned sidecar loses its in-memory session and task state: resync.
      if (event.type === 'runtime.error' && event.code === 'runtime_restarted') {
        void bootstrap();
      }
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch((error) => setError(error));

    void bootstrap();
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

  const store = useMemo<Store>(
    () => ({
      state,
      setNav: (nav) => dispatch({ type: 'patch', patch: { nav } }),
      clearMessages: () => dispatch({ type: 'reset-conversation' }),
      startQuickChat: async () => {
        try {
          const workspace = await rpc('workspace.quickChat');
          dispatch({
            type: 'patch',
            patch: {
              quickWorkspace: workspace,
              workspaces: stateRef.current.workspaces.filter((item) => item.id !== workspace.id),
              activeWorkspaceId: workspace.id,
              nav: 'chat',
              activeTaskId: undefined,
              conversationId: undefined,
              messages: [],
              streaming: '',
              activity: [],
              fileChanges: [],
              approvals: [],
              runStatus: 'idle',
              runSummary: undefined,
              progress: undefined,
              focusFile: undefined,
            },
          });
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
        const workspaceId = stateRef.current.activeWorkspaceId;
        if (!workspaceId) {
          dispatch({ type: 'patch', patch: { error: 'Select a project before sending a request.' } });
          return;
        }
        dispatch({ type: 'user-message', content });
        try {
          const result = await rpc('chat.send', {
            workspaceId,
            ...(stateRef.current.conversationId ? { conversationId: stateRef.current.conversationId } : {}),
            content,
          });
          dispatch({
            type: 'patch',
            patch: { conversationId: result.conversationId, activeTaskId: result.taskId },
          });
          void refreshTasks().catch(() => undefined);
          void rpc('conversation.list', {})
            .then((list) => dispatch({ type: 'patch', patch: { conversations: list.conversations } }))
            .catch(() => undefined);
        } catch (error) {
          dispatch({
            type: 'patch',
            patch: {
              busy: false,
              runStatus: 'failed',
              runSummary: error instanceof Error ? error.message : String(error),
              progress: undefined,
            },
          });
          setError(error);
        }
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
        dispatch({
          type: 'patch',
          patch: { approvals: stateRef.current.approvals.filter((a) => a.id !== approvalId) },
        });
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
          await rpc('file.restore', { workspaceId, path: change.path, content: change.before });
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
              activeWorkspaceId: workspace.id,
              fileChanges: [],
            },
          });
          return workspace;
        } catch (error) {
          setError(error);
          return null;
        }
      },

      selectWorkspace: async (id) => {
        try {
          const workspace = await rpc('workspace.select', { workspaceId: id });
          dispatch({
            type: 'patch',
            patch: {
              activeWorkspaceId: workspace.id,
              conversationId: undefined,
              messages: [],
              streaming: '',
              activity: [],
              fileChanges: [],
              runStatus: 'idle',
              runSummary: undefined,
              progress: undefined,
            },
          });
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
          patch: { notice: 'Model roles saved.', settings: { ...(stateRef.current.settings as Settings), roles } },
        });
      },

      removeProvider: async (providerId) => {
        await rpc('provider.remove', { providerId });
        await refreshProviders();
      },

      updateSettings: async (patch) => {
        await rpc('settings.set', { patch });
        dispatch({
          type: 'patch',
          patch: { settings: { ...(stateRef.current.settings as Settings), ...patch } },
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
          const result = await rpc('conversation.messages', { conversationId });
          dispatch({
            type: 'patch',
            patch: {
              conversationId,
              messages: result.messages,
              streaming: '',
              activity: [],
              nav: 'chat',
              runStatus: 'idle',
              runSummary: undefined,
              progress: undefined,
            },
          });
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
