import React, { useEffect, useState } from 'react';
import { useApp } from '../../store.js';
import { BrandMark, Icon } from '../../components/Icon.js';
import { Empty, Field, PageHeader, Pill } from '../../components.js';
import { rpc } from '../../services/ipc.js';

interface Repository {
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

interface PrStatus {
  number: number;
  url: string;
  state: string;
  mergeable: boolean | null;
  checks: Array<{ name: string; status: string; conclusion: string | null }>;
}

export function GitHubView(): JSX.Element {
  const { state, beginAuth, logout, installGitHubApp, listRepositories } = useApp();
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [reposBusy, setReposBusy] = useState(false);
  const [reposError, setReposError] = useState('');
  const [prInput, setPrInput] = useState({ owner: '', repo: '', number: '' });
  const [pr, setPr] = useState<PrStatus | undefined>();
  const [prError, setPrError] = useState('');
  const [prBusy, setPrBusy] = useState(false);

  const load = async () => {
    setReposBusy(true);
    setReposError('');
    try {
      setRepositories(await listRepositories());
    } catch (error) {
      setReposError(error instanceof Error ? error.message : String(error));
    } finally {
      setReposBusy(false);
    }
  };

  useEffect(() => {
    if (state.auth.authenticated && repositories.length === 0 && !reposBusy) void load();
  }, [state.auth.authenticated]);

  useEffect(() => {
    if (state.auth.authenticated && state.notice?.includes('GitHub App connected')) void load();
  }, [state.notice]);

  const checkPr = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!state.activeWorkspaceId) {
      setPrError('Select a workspace first; PR checks use its repository remote.');
      return;
    }
    const number = Number(prInput.number);
    if (!number || number <= 0) {
      setPrError('Enter a valid pull request number.');
      return;
    }
    setPrBusy(true);
    setPrError('');
    try {
      const result = await rpc('github.prStatus', {
        workspaceId: state.activeWorkspaceId,
        number,
      });
      setPr(result as PrStatus);
    } catch (error) {
      setPr(undefined);
      setPrError(error instanceof Error ? error.message : String(error));
    } finally {
      setPrBusy(false);
    }
  };

  if (!state.auth.authenticated) {
    return (
      <div className="page narrow">
        <div className="connect-card">
          <BrandMark size="large" />
          <div className="eyebrow">GitHub integration</div>
          <h2 className="page-title">Connect GitHub to EVA</h2>
          <p className="page-sub">
            GitHub sign-in creates your EVA account. The EVA GitHub App is installed separately, with access only
            to the repositories you choose.
          </p>
          <div className="connect-points">
            <div><Icon name="shield" size={14} /><span>OAuth only. Your GitHub password never touches EVA.</span></div>
            <div><Icon name="git-branch" size={14} /><span>Install the App once, then select repositories.</span></div>
            <div><Icon name="shield" size={14} /><span>The App private key stays on the EVA API server.</span></div>
          </div>
          <button className="primary connect-action" onClick={() => void beginAuth()} disabled={state.authBusy}>
            {state.authBusy ? 'Waiting for GitHub…' : 'Continue with GitHub'}
            <Icon name="external" size={13} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="Source & review"
        title="GitHub"
        description="Remote operations use the EVA API and a short-lived GitHub App installation token. Local git keeps using your existing credentials."
      />

      <div className="card account-card">
        <div className="row">
          <div className="account-avatar large">{state.auth.user?.login?.slice(0, 2).toUpperCase() ?? 'GH'}</div>
          <div className="grow">
            <div className="card-title" style={{ margin: 0 }}>{state.auth.user?.login}</div>
            <div className="hint">
              Connected via GitHub{state.auth.offline ? ' · offline (cached session)' : ''}
            </div>
          </div>
          <Pill tone={state.auth.offline ? 'warn' : 'ok'}>{state.auth.offline ? 'cached' : 'connected'}</Pill>
          <button className="ghost" onClick={() => void logout()}>Sign out</button>
        </div>
        <div className="divider" />
        <div className="github-actions">
          <button className="primary" onClick={() => void installGitHubApp()}>
            <Icon name="github" size={13} /> Install EVA GitHub App
          </button>
          <button onClick={() => void load()} disabled={reposBusy}>
            {reposBusy ? <span className="spinner small" /> : <Icon name="refresh" size={13} />}
            {reposBusy ? 'Loading repositories' : 'Refresh repositories'}
          </button>
          <span className="hint grow">
            Repository metadata, contents, pull requests. You choose which repositories the App can access.
          </span>
        </div>
        {reposError ? <div className="panel-error" style={{ margin: '9px 0 0' }}>{reposError}</div> : null}
      </div>

      <div className="card">
        <div className="card-title row">
          <span className="grow">Connected repositories</span>
          {repositories.length > 0 ? <Pill>{repositories.length}</Pill> : null}
        </div>
        {repositories.length === 0 ? (
          <Empty
            icon="github"
            title={reposBusy ? 'Loading repositories' : 'No repositories loaded'}
            body="Install the EVA GitHub App, then refresh. The App's installation lets EVA read and write only the repositories you grant."
            action={<button onClick={() => void installGitHubApp()}>Install GitHub App</button>}
          />
        ) : (
          <table className="plain">
            <thead>
              <tr>
                <th>Repository</th>
                <th>Default branch</th>
                <th>Visibility</th>
              </tr>
            </thead>
            <tbody>
              {repositories.map((repository) => (
                <tr key={repository.fullName}>
                  <td className="mono">{repository.fullName}</td>
                  <td className="mono">{repository.defaultBranch}</td>
                  <td>{repository.private ? <Pill>private</Pill> : <Pill tone="ok">public</Pill>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <div className="card-title">Pull request status</div>
        <form className="col" onSubmit={checkPr}>
          <div className="row wrap">
            <div className="grow">
              <Field label="Owner">
                <input value={prInput.owner} onChange={(event) => setPrInput({ ...prInput, owner: event.target.value })} placeholder="from git remote" />
              </Field>
            </div>
            <div className="grow">
              <Field label="Repository">
                <input value={prInput.repo} onChange={(event) => setPrInput({ ...prInput, repo: event.target.value })} placeholder="from git remote" />
              </Field>
            </div>
            <div style={{ width: 120 }}>
              <Field label="PR number">
                <input value={prInput.number} onChange={(event) => setPrInput({ ...prInput, number: event.target.value })} inputMode="numeric" />
              </Field>
            </div>
            <div style={{ alignSelf: 'end' }}>
              <button className="primary" type="submit" disabled={prBusy}>
                {prBusy ? 'Checking…' : 'Check'}
              </button>
            </div>
          </div>
          <span className="hint">
            Owner and repository default to the active workspace's git remote. Pull requests are normally created by
            Eva in Chat after pushing a branch, which requires approval.
          </span>
        </form>
        {prError ? <div className="panel-error" style={{ margin: '9px 0 0' }}>{prError}</div> : null}
        {pr ? (
          <div className="stack" style={{ marginTop: 12 }}>
            <div className="row">
              <Pill tone={pr.state === 'open' ? 'ok' : 'default'}>{pr.state}</Pill>
              <a href={pr.url} target="_blank" rel="noreferrer">
                #{pr.number}
              </a>
              <span className="hint">mergeable: {String(pr.mergeable)}</span>
            </div>
            {pr.checks.length === 0 ? (
              <div className="hint">No check runs reported.</div>
            ) : (
              <table className="plain">
                <thead>
                  <tr>
                    <th>Check</th>
                    <th>Status</th>
                    <th>Conclusion</th>
                  </tr>
                </thead>
                <tbody>
                  {pr.checks.map((check) => (
                    <tr key={check.name}>
                      <td>{check.name}</td>
                      <td className="mono">{check.status}</td>
                      <td className="mono">{check.conclusion ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
