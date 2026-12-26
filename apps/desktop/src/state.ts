import type { AgentInfo, ApprovalView, AuthState, ChatMessageRecord, ConversationRecord, EvaEvent, ProviderSummary, TaskRecord, Workspace } from '@eva/shared';
import type { RuntimeStatus } from './services/ipc.js';
import { isQuickChatWorkspace } from './workspaces.js';

export type Nav =
  | 'chat'
  | 'browser'
  | 'terminal'
  | 'threads'
  | 'projects'
  | 'github'
  | 'tasks'
  | 'settings'
  | 'changes'
  | 'files'
  | 'source-control'
  | 'pull-requests';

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

export interface WorkspaceRun {
  taskId: string;
  conversationId: string;
  status: 'running' | 'waiting';
  progress?: string;
}

export interface Settings {
  autonomy: 'readonly' | 'strict' | 'balanced' | 'trusted' | 'full-access';
  allowCloud: boolean;
  apiBaseUrl: string;
  activeWorkspaceId: string | null;
  roles: Record<string, { providerId: string; model: string }>;
  agentId: string;
  onboardingComplete: boolean;
  computerControl?: boolean;
  computerControlSupported?: boolean;
}

export interface State {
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
  worktreeThreads: Workspace[];
  quickWorkspace?: Workspace;
  activeWorkspaceId?: string;
  /** In-flight tasks per workspace, so parallel threads keep their own status. */
  runs: Record<string, WorkspaceRun>;
  taskWorkspaces: Record<string, string>;
  taskConversations: Record<string, string>;
  conversationViews: Record<string, ConversationView>;
  focusFile?: { workspaceId: string; path: string; nonce: number };
  providers: ProviderSummary[];
  agents: AgentInfo[];
  /** Agent selected for the open conversation, or the default for a new chat. */
  agentId: string;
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
  runStatus: 'idle' | 'running' | 'waiting' | 'completed' | 'unverified' | 'failed' | 'cancelled';
  runSummary?: string;
  progress?: string;
  model?: { model: string; providerId: string; reason: string };
}

export const initialState: State = {
  nav: 'chat',
  booting: true,
  shellPresent: false,
  auth: { authenticated: false },
  authBusy: false,
  workspaces: [],
  worktreeThreads: [],
  runs: {},
  taskWorkspaces: {},
  taskConversations: {},
  conversationViews: {},
  providers: [],
  agents: [],
  agentId: 'native',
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

export type Action =
  | { type: 'patch'; patch: Partial<State> }
  | { type: 'select-conversation'; workspaceId: string; conversationId?: string; messages: ChatMessageRecord[]; agentId?: string }
  | { type: 'event'; event: EvaEvent }
  | { type: 'user-message'; content: string }
  | { type: 'clear-error' }
  | { type: 'reset-conversation' };

function reduceAction(state: State, action: Action): State {
  switch (action.type) {
    case 'select-conversation': {
      const cached = action.conversationId ? state.conversationViews[action.conversationId] : undefined;
      const run = state.runs[action.workspaceId];
      const visibleRun = run?.conversationId === action.conversationId ? run : undefined;
      return {
        ...state, ...emptyView(), ...cached,
        activeWorkspaceId: action.workspaceId,
        conversationId: action.conversationId,
        agentId: action.agentId ?? cached?.agentId ?? state.settings?.agentId ?? 'native',
        messages: cached?.messages ?? action.messages,
        busy: Boolean(visibleRun),
        activeTaskId: visibleRun?.taskId ?? cached?.activeTaskId,
        runStatus: visibleRun ? visibleRun.status === 'waiting' ? 'waiting' : 'running' : cached?.runStatus ?? 'idle',
        nav: 'chat', focusFile: undefined,
      };
    }
    case 'patch':
      return { ...state, ...action.patch };
    case 'clear-error':
      return { ...state, error: undefined, notice: undefined };
    case 'user-message':
      return {
        ...state,
        streaming: '',
        activity: [],
        fileChanges: [],
        activeTaskId: undefined,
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
      if (state.busy) return state;
      return { ...state, ...emptyView(), agentId: state.settings?.agentId ?? 'native' };
    case 'event':
      return routeEvent(state, action.event);
    default:
      return state;
  }
}

function isVisibleTask(state: State, taskId: string): boolean {
  return state.activeTaskId === taskId && state.taskWorkspaces[taskId] !== undefined;
}

function withoutRun(state: State, taskId: string): Record<string, WorkspaceRun> {
  const runs = { ...state.runs };
  for (const [workspaceId, run] of Object.entries(runs)) {
    if (run.taskId === taskId) delete runs[workspaceId];
  }
  return runs;
}

function applyEvent(state: State, event: EvaEvent): State {
  switch (event.type) {
    case 'assistant.delta':
      if (!isVisibleTask(state, event.taskId)) return state;
      return { ...state, streaming: state.streaming + event.text };
    case 'assistant.message':
      if (!isVisibleTask(state, event.taskId)) return state;
      return {
        ...state,
        streaming: '',
        messages: [
          ...state.messages.filter((message) => message.id !== event.messageId),
          {
            id: event.messageId,
            conversationId: event.conversationId,
            role: 'assistant',
            content: event.content,
            createdAt: Date.now(),
          },
        ],
      };
    case 'task.started': {
      const taskWorkspaces = { ...state.taskWorkspaces, [event.taskId]: event.workspaceId };
      const taskConversations = { ...state.taskConversations, [event.taskId]: event.conversationId };
      const runs = {
        ...state.runs,
        [event.workspaceId]: {
          taskId: event.taskId,
          conversationId: event.conversationId,
          status: 'running' as const,
        },
      };
      if (event.workspaceId !== state.activeWorkspaceId) {
        return { ...state, taskWorkspaces, taskConversations, runs };
      }
      return {
        ...state,
        taskWorkspaces,
        taskConversations,
        runs,
        busy: true,
        activeTaskId: event.taskId,
        conversationId: event.conversationId,
        messages: state.messages.at(-1)?.role === 'user' && state.messages.at(-1)?.content === event.goal ? state.messages
          : [...state.messages, { id: `voice-${event.taskId}`, conversationId: event.conversationId, role: 'user', content: event.goal, createdAt: Date.now() }],
        activity: [],
        fileChanges: [],
        streaming: '',
        runStatus: 'running',
        runSummary: undefined,
        progress: 'Preparing workspace',
      };
    }
    case 'tool.started':
      if (!isVisibleTask(state, event.taskId)) return state;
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
      if (!isVisibleTask(state, event.taskId)) return state;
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
      if (!isVisibleTask(state, event.taskId)) return state;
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
      if (!isVisibleTask(state, event.taskId)) return state;
      return {
        ...state,
        model: { model: event.model, providerId: event.providerId, reason: event.reason },
      };
    case 'approval.required': {
      const runs = { ...state.runs };
      const run = runs[event.approval.workspaceId];
      if (run) runs[event.approval.workspaceId] = { ...run, status: 'waiting' };
      const visible = event.approval.workspaceId === state.activeWorkspaceId;
      return {
        ...state,
        runs,
        runStatus: visible ? 'waiting' : state.runStatus,
        progress: visible ? 'Waiting for approval' : state.progress,
        approvals: [...state.approvals.filter((a) => a.id !== event.approval.id), event.approval],
      };
    }
    case 'approval.resolved': {
      const workspaceId = state.taskWorkspaces[event.taskId];
      const runs = { ...state.runs };
      if (workspaceId && runs[workspaceId]?.taskId === event.taskId) {
        runs[workspaceId] = { ...runs[workspaceId]!, status: 'running' };
      }
      const visible = workspaceId === state.activeWorkspaceId;
      return {
        ...state,
        runs,
        runStatus: visible ? 'running' : state.runStatus,
        progress: visible ? (event.granted ? 'Approval granted' : 'Approval denied') : state.progress,
        approvals: state.approvals.filter((a) => a.id !== event.approvalId),
      };
    }
    case 'task.completed':
    case 'task.failed':
    case 'task.cancelled': {
      const visible = isVisibleTask(state, event.taskId);
      const tasks: TaskRecord[] = state.tasks.map((task) =>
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
      );
      const next = {
        ...state,
        runs: withoutRun(state, event.taskId),
        taskWorkspaces: { ...state.taskWorkspaces },
        taskConversations: { ...state.taskConversations },
        tasks,
        approvals: state.approvals.filter((a) => a.taskId !== event.taskId),
      };
      delete next.taskWorkspaces[event.taskId];
      delete next.taskConversations[event.taskId];
      if (!visible) return next;
      return {
        ...next,
        busy: false,
        streaming: '',
        runStatus:
          event.type === 'task.completed' ? event.verification?.verified === false ? 'unverified' : 'completed' : event.type === 'task.failed' ? 'failed' : 'cancelled',
        runSummary:
          event.type === 'task.completed'
            ? event.verification?.verified === false ? event.verification.reason : event.summary
            : event.type === 'task.failed'
              ? event.message
              : 'Task cancelled',
        progress: undefined,
      };
    }
    case 'workspace.updated':
      if (isQuickChatWorkspace(event.workspace, state.runtime?.dataDir)) {
        return { ...state, quickWorkspace: event.workspace };
      }
      if (event.workspace.worktree) {
        return {
          ...state,
          worktreeThreads: [
            event.workspace,
            ...state.worktreeThreads.filter((w) => w.id !== event.workspace.id),
          ],
        };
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
      if (['runtime_crashed', 'runtime_unavailable', 'runtime_restarted'].includes(event.code)) {
        return { ...state, ...emptyView(), runs: {}, taskWorkspaces: {}, taskConversations: {},
          conversationViews: {}, approvals: [], error: event.message,
          status: { running: false, restarts: state.status?.restarts ?? 0, detail: event.message } };
      }
      return { ...state, error: event.message, authBusy: event.code === 'auth_failed' ? false : state.authBusy };
    case 'task.progress':
      if (!isVisibleTask(state, event.taskId)) return state;
      return { ...state, progress: event.message };
    case 'file.changed':
      if (!isVisibleTask(state, event.taskId)) return state;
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

type ConversationView = Pick<State, 'activeTaskId' | 'conversationId' | 'agentId' | 'messages' | 'streaming' | 'busy' | 'activity' | 'fileChanges' | 'runStatus' | 'runSummary' | 'progress' | 'model'>;

function viewOf(state: State): ConversationView {
  const { activeTaskId, conversationId, agentId, messages, streaming, busy, activity, fileChanges, runStatus, runSummary, progress, model } = state;
  return { activeTaskId, conversationId, agentId, messages, streaming, busy, activity, fileChanges, runStatus, runSummary, progress, model };
}

function emptyView(): ConversationView {
  return { activeTaskId: undefined, conversationId: undefined, agentId: 'native', messages: [], streaming: '', busy: false,
    activity: [], fileChanges: [], runStatus: 'idle', runSummary: undefined, progress: undefined, model: undefined };
}

// Keep events for background conversations as well as the visible one. Switching
// tabs must not drop streamed text, approvals, tool output, or file changes.
function routeEvent(state: State, event: EvaEvent): State {
  const taskId = 'taskId' in event ? event.taskId : undefined;
  const conversationId = event.type === 'task.started' ? event.conversationId : taskId ? state.taskConversations[taskId] : undefined;
  const workspaceId = event.type === 'task.started' ? event.workspaceId : taskId ? state.taskWorkspaces[taskId] : undefined;
  const startingHere = event.type === 'task.started' && workspaceId === state.activeWorkspaceId && ((state.busy && !state.activeTaskId) || !state.conversationId);
  if (!conversationId || !workspaceId || conversationId === state.conversationId || startingHere) return applyEvent(state, event);
  const background = applyEvent({ ...state, ...emptyView(), ...state.conversationViews[conversationId],
    activeWorkspaceId: workspaceId, conversationId, activeTaskId: taskId }, event);
  return { ...background, ...viewOf(state), activeWorkspaceId: state.activeWorkspaceId,
    conversationViews: { ...state.conversationViews, [conversationId]: viewOf(background) } };
}

export function reducer(state: State, action: Action): State {
  const next = reduceAction(state, action);
  if (!next.conversationId) return next;
  return { ...next, conversationViews: { ...next.conversationViews, [next.conversationId]: viewOf(next) } };
}
