import React, { useEffect, useState } from 'react';
import { useApp } from '../../store.js';
import { rpc } from '../../services/ipc.js';
import { Empty, PageHeader, Pill } from '../../components.js';

interface Repo {
  fullName: string;
  owner?: string;
  name?: string;
}

interface Pull {
  number: number;
  title: string;
  state: string;
  user: string;
  base: string;
  head: string;
  url: string;
  draft: boolean;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

export function PullRequestsView(): JSX.Element {
  const { state, setNav } = useApp();
  const [repos, setRepos] = useState<Repo[]>([]);
  const [repo, setRepo] = useState<string>('');
  const [stateFilter, setStateFilter] = useState<'open' | 'closed' | 'all'>('open');
  const [pulls, setPulls] = useState<Pull[]>([]);
  const [selected, setSelected] = useState<Pull | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [files, setFiles] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    void rpc('github.repositories', { workspaceId: state.activeWorkspaceId })
      .then((result: { repositories: Repo[] }) => {
        const list = result.repositories ?? [];
        setRepos(list);
        if (list.length > 0 && !repo) setRepo(list[0]!.fullName);
      })
      .catch((err) => setError(String((err as { message?: string })?.message ?? err)));
  }, [state.activeWorkspaceId]);

  const loadPulls = async () => {
    if (!state.activeWorkspaceId || !repo) return;
    const parts = repo.split('/');
    const owner = parts[0] ?? '';
    const name = parts[1] ?? '';
    if (!owner || !name) return;
    setLoading(true);
    setError(null);
    try {
      const result = await rpc('github.listPullRequests', {
        workspaceId: state.activeWorkspaceId,
        owner,
        repo: name,
        state: stateFilter,
      });
      setPulls((result as { pulls: Pull[] }).pulls ?? []);
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadPulls();
  }, [repo, stateFilter, state.activeWorkspaceId]);

  const loadDetail = async (pull: Pull) => {
    if (!state.activeWorkspaceId || !repo) return;
    const parts = repo.split('/');
    const owner = parts[0] ?? '';
    const name = parts[1] ?? '';
    if (!owner || !name) return;
    setSelected(pull);
    try {
      const result = await rpc('github.getPullRequest', {
        workspaceId: state.activeWorkspaceId,
        owner,
        repo: name,
        number: pull.number,
      });
      setDetail(result);
      const fileResult = await rpc('github.listPullRequestFiles', {
        workspaceId: state.activeWorkspaceId,
        owner,
        repo: name,
        number: pull.number,
      });
      setFiles((fileResult as { files: any[] }).files ?? []);
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err));
    }
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="Code review"
        title="Pull requests"
        description="Browse GitHub pull requests, review checks, and inspect changed files without leaving EVA."
      />
      {error ? <div className="panel-error" style={{ margin: '0 0 12px' }}>{error}</div> : null}

      {repos.length === 0 ? (
        <Empty
          icon="github"
          title="Connect a repository"
          body="Install the EVA GitHub App or connect an account in GitHub settings, then return here to review pull requests."
          action={<button className="primary" onClick={() => setNav('github')}>Open GitHub settings</button>}
        />
      ) : null}

      <div className="row filters-bar">
        <select value={repo} onChange={(event) => setRepo(event.target.value)}>
          <option value="">Select repository…</option>
          {repos.map((item) => (
            <option key={item.fullName} value={item.fullName}>
              {item.fullName}
            </option>
          ))}
        </select>
        <select value={stateFilter} onChange={(event) => setStateFilter(event.target.value as any)}>
          <option value="open">Open</option>
          <option value="closed">Closed</option>
          <option value="all">All</option>
        </select>
        <button onClick={() => void loadPulls()}>Refresh</button>
      </div>

      <div className="pr-layout">
        <div className="card pr-list-card">
          <div className="card-title row">
            <span className="grow">Pull requests</span>
            {loading ? <span className="spinner small" /> : <span className="pill">{pulls.length}</span>}
          </div>
          <div className="list">
            {pulls.length === 0 && !loading ? <div className="sc-empty-title">No {stateFilter} pull requests</div> : null}
            {pulls.map((pull) => (
              <button key={pull.number} className="list-item" onClick={() => void loadDetail(pull)}>
                <div className="grow">
                  <div className="name truncate">
                    #{pull.number} {pull.title}
                  </div>
                  <div className="meta">
                    {pull.state}
                    {pull.draft ? ' · draft' : ''} · {pull.user} · {pull.base} ← {pull.head}
                    {pull.additions !== undefined ? ` · +${pull.additions} -${pull.deletions ?? 0}` : ''}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>

        <div className="card grow pr-detail-card">
          {selected ? (
            <>
              <div className="pr-detail-head">
                <div className="card-title">
                  #{selected.number} {selected.title}
                </div>
                <Pill tone={selected.state === 'open' ? 'ok' : 'default'}>{selected.state}</Pill>
              </div>
              <div className="meta" style={{ marginBottom: 8 }}>
                {selected.state}
                {selected.draft ? ' · draft' : ''} · {selected.user} · {selected.base} ← {selected.head}
              </div>
              {detail ? (
                <div className="stack">
                  <div>Mergeable: {String(detail.mergeable)}</div>
                  <div>
                    Checks:{' '}
                    {detail.checks?.length
                      ? detail.checks.map((check: any) => `${check.name}: ${check.conclusion ?? check.status}`).join(', ')
                      : 'none'}
                  </div>
                  <a href={selected.url} target="_blank" rel="noreferrer">
                    Open on GitHub
                  </a>
                  <div className="label" style={{ marginTop: 8 }}>Changed files</div>
                  <div className="list">
                    {files.map((file) => (
                      <div key={file.filename} className="stack" style={{ marginBottom: 12 }}>
                        <div className="row" style={{ justifyContent: 'space-between' }}>
                          <span className="mono">{file.filename}</span>
                          <span className="meta">
                            {file.status} +{file.additions} -{file.deletions}
                          </span>
                        </div>
                        {file.patch ? <pre className="pr-patch mono">{file.patch}</pre> : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="muted">Loading details…</div>
              )}
            </>
          ) : (
            <div className="pr-placeholder">
              <div className="empty-icon">PR</div>
              <div className="sc-empty-title">Select a pull request</div>
              <p className="hint">Review its description, checks, and changed files here.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}