import { describe, expect, test } from 'bun:test';
import type { EvaEvent } from '@eva/shared';
import { initialState, reducer, type State } from './state.js';

function event(state: State, event: EvaEvent) { return reducer(state, { type: 'event', event }); }
function start(state: State, workspaceId = 'a', conversationId = 'chat-a', taskId = 'task-a') {
  return event(state, { type: 'task.started', workspaceId, conversationId, taskId, goal: 'Work' });
}
function select(state: State, workspaceId: string, conversationId?: string) {
  return reducer(state, { type: 'select-conversation', workspaceId, conversationId, messages: [] });
}
function running() {
  const state = reducer({ ...initialState, activeWorkspaceId: 'a' }, { type: 'user-message', content: 'Work' });
  return start(state);
}

describe('conversation state', () => {
  test('restores the conversation agent and resets a new chat to the default', () => {
    const settings = {
      autonomy: 'balanced' as const,
      allowCloud: true,
      apiBaseUrl: '',
      activeWorkspaceId: null,
      roles: {},
      agentId: 'codex-cli',
      onboardingComplete: true,
    };
    let state = reducer(
      { ...initialState, settings },
      { type: 'select-conversation', workspaceId: 'a', conversationId: 'chat-a', messages: [], agentId: 'claude-code' }
    );
    expect(state.agentId).toBe('claude-code');
    state = reducer(state, { type: 'reset-conversation' });
    expect(state.agentId).toBe('codex-cli');
  });

  test('keeps background streaming, tool output, and changes when switching projects', () => {
    let state = select(running(), 'b');
    state = event(state, { type: 'assistant.delta', taskId: 'task-a', conversationId: 'chat-a', text: 'Reading files' });
    state = event(state, { type: 'tool.started', taskId: 'task-a', callId: 'call', name: 'run_command', category: 'read', args: {} });
    state = event(state, { type: 'tool.output', taskId: 'task-a', callId: 'call', stream: 'stdout', chunk: 'ok' });
    state = event(state, { type: 'file.changed', taskId: 'task-a', path: 'a.ts', operation: 'update', before: 'a', after: 'b', diff: 'diff' });
    expect(state.streaming).toBe('');
    expect(state.activity).toHaveLength(0);
    expect(state.fileChanges).toHaveLength(0);
    state = select(state, 'a', 'chat-a');
    expect(state.streaming).toBe('Reading files');
    expect(state.activity[0]?.output).toBe('ok');
    expect(state.fileChanges[0]?.path).toBe('a.ts');
    expect(state.busy).toBe(true);
    expect(state.messages[0]?.content).toBe('Work');
  });

  test('does not append a running task to another conversation in the same project', () => {
    let state = select(running(), 'a', 'older-chat');
    state = event(state, { type: 'assistant.message', taskId: 'task-a', conversationId: 'chat-a', messageId: 'reply', content: 'Done' });
    state = event(state, { type: 'task.completed', taskId: 'task-a', summary: 'Done' });
    expect(state.conversationId).toBe('older-chat');
    expect(state.messages).toHaveLength(0);
    expect(state.runStatus).toBe('idle');
    state = select(state, 'a', 'chat-a');
    expect(state.messages.at(-1)?.content).toBe('Done');
    expect(state.busy).toBe(false);
    expect(state.runStatus).toBe('completed');
    expect(state.runs).toEqual({});
  });

  test('keeps independent runs alive when one task finishes', () => {
    let state = select(running(), 'b');
    state = reducer(state, { type: 'user-message', content: 'Second task' });
    state = start(state, 'b', 'chat-b', 'task-b');
    state = event(state, { type: 'task.cancelled', taskId: 'task-a' });
    expect(state.busy).toBe(true);
    expect(state.activeTaskId).toBe('task-b');
    expect(Object.keys(state.runs)).toEqual(['b']);
  });

  test('new chat clears prior task review and does not discard a live task', () => {
    let state = running();
    expect(reducer(state, { type: 'reset-conversation' }).busy).toBe(true);
    state = event(state, { type: 'task.completed', taskId: 'task-a', summary: 'Done' });
    state = reducer(state, { type: 'reset-conversation' });
    expect(state.conversationId).toBeUndefined();
    expect(state.activeTaskId).toBeUndefined();
    expect(state.fileChanges).toEqual([]);
  });

  test('shows unverified completion and clears all live state after a runtime crash', () => {
    let state = event(running(), { type: 'task.completed', taskId: 'task-a', summary: 'Edited', verification: { required: true, verified: false, reason: 'No test' } });
    expect(state.runStatus).toBe('unverified');
    state = event(running(), { type: 'runtime.error', code: 'runtime_crashed', message: 'Restarting' });
    expect(state.busy).toBe(false);
    expect(state.runs).toEqual({});
    expect(state.conversationViews).toEqual({});
    expect(state.status?.running).toBe(false);
  });
});
