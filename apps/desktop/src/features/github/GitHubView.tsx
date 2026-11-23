import React, { useState } from 'react';
import { useApp } from '../../store.js';
import { Empty, Field, Pill } from '../../components.js';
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
        <h2 className="page-title">GitHub</h2>
        <p className="page-sub">
          Signing in with GitHub creates your Eva account. The Eva GitHub App is separate and is installed with
          read/write access to only the repositories you choose.
        </p>
        <div className="card">
          <div className="card-title">Account</div>
          <p className="muted">
            Eva authenticates you with GitHub OAuth. Your password never touches Eva, and the desktop never holds
            the GitHub App private key.
          </p>
          <button className="primary" onClick={() => void beginAuth()} disabled={state.authBusy}>
            {state.authBusy ? 'Waiting for GitHub…' : 'Continue with GitHub'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <h2 className="page-title">GitHub</h2>
      <p className="page-sub">
        Remote operations go through the Eva API and a short-lived GitHub App installation token. Local git uses
        your existing credentials.
      </p>

      <div className="card">
        <div className="row">
          <div className="grow">
            <div className="card-title" style={{ margin: 0 }}>Account</div>
            <div className="muted">
              Signed in as <strong>{state.auth.user?.login}</strong>
              {state.auth.offline ? ' · offline (cached session)' : ''}
            </div>
          </div>
          <button onClick={() => void logout()}>Sign out</button>
        </div>
        <div className="divider" />
        <div className="row wrap">
          <button className="primary" onClick={() => void installGitHubApp()}>
            Install Eva GitHub App
          </button>
          <button onClick={() => void load()} disabled={reposBusy}>
            {reposBusy ? 'Loading…' : 'Load repositories'}
          </button>
          <span className="hint">
            Permissions requested: repository metadata, contents, pull requests. Choose the repositories during
            installation.
          </span>
        </div>
        {reposError ? <div className="hint" style={{ color: 'var(--danger)', marginTop: 8 }}>{reposError}</div> : null}
      </div>

      <div className="card">
        <div className="card-title">Connected repositories</div>
        {repositories.length === 0 ? (
          <Empty title="No repositories loaded" body="Install the App, then load the repositories it can access." />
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
        {prError ? <div className="hint" style={{ color: 'var(--danger)', marginTop: 8 }}>{prError}</div> : null}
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
