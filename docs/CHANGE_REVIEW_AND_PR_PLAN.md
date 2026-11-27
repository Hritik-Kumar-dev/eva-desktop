# Stage 1 — Audit and Integration Proposal

## Existing capabilities relevant to this feature

- Agent turns emit `tool.started`, `tool.output`, `tool.completed`, `tool.failed`,
  `assistant.delta`, and task lifecycle events over NDJSON.
- File tools: `list_files`, `read_file`, `search_code`, `write_file`, `apply_patch`,
  `delete_file` (workspace-contained, realpath-checked).
- Git tools: `git_status`, `git_diff`, `git_log`, `git_list_branches`,
  `git_create_branch`, `git_checkout`, `git_stage`, `git_commit`, `git_push`,
  `git_worktree_create`.
- GitHub tools: `github_list_repositories`, `github_create_pr`, `github_pr_status`.
- GitHub backend exposes install, repos, PR create/status, webhooks.
- Approvals are fingerprint-bound, single-use, cancellable, TTL-based.
- Verification gate re-prompts when files change without test/build evidence.
- Desktop UI has Chat, Projects, Tasks, GitHub, Settings; GitHub view only loads
  repos and checks one PR by number.
- SQLite stores workspaces, conversations, messages, tasks, task events,
  approvals, connected repositories.

## Gaps against the requested feature

1. No live diff viewer or file-change panel.
2. No baseline capture before Eva writes a file; no post-write diff.
3. No accept/reject change controls.
4. No source-control panel (branch, staged/unstaged, commits, push/pull).
5. No PR explorer (list/search/filter, commits, files, comments, checks).
6. No PR diff/comparison UI or review actions.
7. No grouped file-change events streamed to the frontend.
8. No handling for renamed/binary files in UI.
9. No React tests for any of the above.

## Proposed integration changes

### A. Runtime events and data
- Add `file.changed` event with taskId, path, operation, before/after hashes,
  unified diff, and grouped task file-change list.
- Persist file-change baselines in task events or a new `task_file_changes` table.
- Reuse `git_diff` for accurate diffs; never let the model generate diffs.
- Capture original file content before `write_file`/`apply_patch`/`delete_file`.

### B. Diff viewer
- Add a reusable React diff component using Monaco DiffEditor or a lightweight
  unified diff renderer, depending on bundle cost.
- Support inline and side-by-side modes, line numbers, syntax highlighting,
  added/deleted/renamed status, and file navigation.
- Add read-only full-file view.

### C. Change review
- Track per-file and per-task accept/reject state in the frontend.
- Accept/reject must restore the captured baseline for rejected files and verify
  resulting content.
- Preserve unrelated user changes by applying only Eva's recorded patch.

### D. Source control panel
- Reuse git tools via runtime RPC or direct tool invocation.
- Show branch, status, staged/unstaged, commits, remote sync.
- Add stage/unstage/commit/branch/push/pull actions with approvals.

### E. PR explorer and review
- Extend GitHub backend with list PRs, get PR, commits, files, comments, reviews,
  checks, and review submission endpoints.
- Add frontend PR list/detail/diff/review panels.
- Keep merge disabled unless explicitly requested and confirmed.

### F. UI placement
- Add tabs/panels without replacing chat: `Changes`, `Source Control`,
  `Pull Requests`.
- Keep approvals and activity chips in chat.

## Recommended implementation order

1. Stage 2: live diff viewer + change review.
2. Stage 3: source control panel.
3. Stage 4: PR explorer.
4. Stage 5: PR comparison + review actions.
5. Stage 6: tests and docs.

## Open questions

- Whether to add Monaco or a smaller diff library.
- Whether to store file baselines in SQLite or task events.
- How to expose grouped file changes to the frontend most simply.
