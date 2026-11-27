# Phase 1 Plan — Autonomous Task Execution Foundation

## Existing foundation already implemented

- Tasks, task events, approvals, conversations, workspaces and memories are persisted in SQLite.
- `runAgentTurn` already supports multi-step tool loops, approvals, cancellation,
  verification retries and changed-file tracking.
- Runtime streams typed task/tool/approval events to the desktop.
- File, Git and GitHub tools are workspace-scoped and permission-gated.
- Recovery is partial: unfinished tasks can be loaded, but there is no explicit
  checkpoint/resume policy yet.

## Gaps to close in this milestone

1. No explicit task plan or task-step persistence.
2. No capability registry; tools are registered directly by `createCodingRegistry()`.
3. No idempotency/recovery checkpoint model.
4. No background task queue or scheduler.
5. No dedicated task dashboard/history UI beyond Tasks view.
6. No structured `task.step.*` events.
7. No crash-safe resume policy.

## Recommended implementation scope

### Step 1: Task steps and plans
- Add `task_steps` table with status, input, result, error and timestamps.
- Persist plan steps generated before execution.
- Emit `task.step.started` and `task.step.completed`.

### Step 2: Capability registry
- Wrap existing tool definitions in a registry with metadata:
  id, group, permission level, timeout, cancellation and verification strategy.
- Keep tool implementations unchanged.

### Step 3: Recovery checkpoints
- Add `task_checkpoints` or reuse task_events with checkpoint kind.
- On runtime startup, load non-terminal tasks and mark them `paused` until
  explicitly resumed.

### Step 4: UI integration
- Extend Tasks view with plan, current step, event history and filters.
- Add cancel/resume controls that call runtime methods.

### Step 5: Tests
- Task lifecycle, cancellation, approval rejection, recovery and provider failure.

## Explicitly out of scope for this milestone

- Browser automation.
- Screen capture or desktop perception.
- Voice expansion.
- Continuous desktop monitoring.
- New LLM providers.