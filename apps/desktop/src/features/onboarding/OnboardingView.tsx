import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../../store.js';
import { Field, Pill } from '../../components.js';
import { ProviderForm } from '../settings/ProviderForm.js';
import { rpc } from '../../services/ipc.js';
import { selectableChatModels } from '../../models.js';

const STEPS = ['welcome', 'auth', 'github', 'provider', 'model', 'workspace', 'test'] as const;
type Step = (typeof STEPS)[number];

export function OnboardingView(): JSX.Element {
  const {
    state,
    beginAuth,
    cancelAuth,
    addWorkspace,
    setRoles,
    updateSettings,
    installGitHubApp,
    testProvider,
    setNav,
  } = useApp();

  const [step, setStep] = useState<Step>(state.auth.authenticated ? 'github' : 'welcome');
  const [selectedModel, setSelectedModel] = useState('');
  const [checks, setChecks] = useState<Array<{ label: string; ok: boolean; detail: string }>>([]);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (step === 'auth' && state.auth.authenticated) setStep('github');
    if (step === 'provider' && !state.auth.authenticated) setStep('auth');
  }, [step, state.auth.authenticated]);

  const stepIndex = STEPS.indexOf(step);

  const models = useMemo(
    () =>
      state.providers.flatMap((provider) =>
        selectableChatModels(provider.models).map((model) => ({
          value: `${provider.id}::${model}`,
          label: `${provider.label} · ${model}`,
          providerId: provider.id,
          model,
        }))
      ),
    [state.providers]
  );

  const next = () => setStep(STEPS[Math.min(STEPS.length - 1, stepIndex + 1)] as Step);
  const back = () => {
    let index = Math.max(0, stepIndex - 1);
    if (STEPS[index] === 'auth' && state.auth.authenticated) index = Math.max(0, index - 1);
    setStep(STEPS[index] as Step);
  };

  const runChecks = async () => {
    setChecking(true);
    setError('');
    const results: Array<{ label: string; ok: boolean; detail: string }> = [];
    try {
      const health = await rpc('runtime.health');
      results.push({ label: 'Local runtime', ok: health.ok, detail: 'responds to health checks' });
    } catch (reason) {
      results.push({ label: 'Local runtime', ok: false, detail: String(reason) });
    }
    try {
      const workspace = await rpc('workspace.list');
      results.push({
        label: 'Workspace',
        ok: workspace.workspaces.length > 0,
        detail:
          workspace.workspaces.length > 0
            ? `${workspace.workspaces[0].root} (${workspace.workspaces[0].git.isRepository ? workspace.workspaces[0].git.branch : 'no git'})`
            : 'no workspace selected',
      });
    } catch (reason) {
      results.push({ label: 'Workspace', ok: false, detail: String(reason) });
    }
    const provider = state.providers[0];
    if (provider) {
      try {
        const test = await testProvider(provider.id);
        results.push({ label: `Model provider (${provider.label})`, ok: test.ok, detail: test.message });
      } catch (reason) {
        results.push({ label: 'Model provider', ok: false, detail: String(reason) });
      }
    } else {
      results.push({ label: 'Model provider', ok: false, detail: 'none configured — add one in Settings' });
    }
    setChecks(results);
    setChecking(false);
  };

  useEffect(() => {
    if (step === 'test') void runChecks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const finish = async () => {
    try {
      await updateSettings({ onboardingComplete: true });
      setNav('chat');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return (
    <div className="onboarding">
      <div className="onboarding-card">
        <div className="steps">
          {STEPS.map((entry, index) => (
            <div
              key={entry}
              className={`step ${index < stepIndex ? 'done' : index === stepIndex ? 'active' : ''}`}
            />
          ))}
        </div>

        <div className="brand" style={{ padding: '0 0 14px' }}>
          <div className="brand-mark">E</div>
          <div>
            <div className="brand-name">EVA</div>
            <div className="brand-sub">Local-first development agent</div>
          </div>
        </div>

        {step === 'welcome' ? (
          <div className="card">
            <h2 className="page-title">Meet Eva — your AI development partner</h2>
            <p className="muted">
              Eva reads, edits and tests real code on this machine. She can inspect repositories, run your build and
              test commands, manage branches, and open pull requests through the Eva GitHub App.
            </p>
            <ul className="muted" style={{ paddingLeft: 18, margin: '10px 0' }}>
              <li>Coding runs locally with your own AI provider or a local model.</li>
              <li>High-impact actions — deleting files, pushing, opening PRs — require approval.</li>
              <li>Source code and API keys never go to the Eva account service.</li>
            </ul>
            <button className="primary" onClick={() => setStep('auth')}>
              Continue
            </button>
          </div>
        ) : null}

        {step === 'auth' ? (
          <div className="card">
            <h3 className="card-title">Step 1 · Sign in with GitHub</h3>
            <p className="muted">
              Eva opens your browser. After you authorize Eva, the callback returns to this app through the
              <code className="inline"> eva:// </code> deep link and registers this device.
            </p>
            <div className="row">
              <button className="primary" onClick={() => void beginAuth()} disabled={state.authBusy}>
                {state.authBusy ? 'Waiting for GitHub…' : 'Continue with GitHub'}
              </button>
              {state.authBusy ? <button onClick={cancelAuth}>Cancel sign-in</button> : null}
            </div>
            <div className="hint" style={{ marginTop: 10 }}>
              {state.authBusy
                ? 'Finish signing in in your browser. If nothing opened, cancel and try again. '
                : null}
              GitHub sign-in is required for Eva Desktop. The legacy CLI remains usable without an account.
            </div>
          </div>
        ) : null}

        {step === 'provider' ? (
          <div className="card">
            <h3 className="card-title">Step 3 · Connect an AI provider</h3>
            <p className="muted">
              Use a local Ollama model, or bring a key for OpenAI, Anthropic, Gemini, OpenRouter or any
              OpenAI-compatible endpoint. Keys are stored in the Linux keyring.
            </p>
            <ProviderForm
              onSaved={() => {
                void rpc('provider.list').then(() => undefined);
              }}
            />
            <div className="divider" />
            <div className="row">
              <button onClick={() => setStep('model')}>Continue</button>
              <button className="ghost" onClick={() => setStep('workspace')}>
                Skip for now
              </button>
            </div>
          </div>
        ) : null}

        {step === 'model' ? (
          <div className="card">
            <h3 className="card-title">Step 4 · Choose a coding model</h3>
            {models.length === 0 ? (
              <div className="hint">No models discovered yet. Add a provider first.</div>
            ) : (
              <Field label="Main / coding model">
                <select value={selectedModel} onChange={(event) => setSelectedModel(event.target.value)}>
                  <option value="">Select a model</option>
                  {models.map((model) => (
                    <option key={model.value} value={model.value}>
                      {model.label}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <div className="row" style={{ marginTop: 12 }}>
              <button
                className="primary"
                disabled={!selectedModel}
                onClick={async () => {
                  const entry = models.find((model) => model.value === selectedModel);
                  if (!entry) return;
                  await setRoles({
                    main: { providerId: entry.providerId, model: entry.model },
                    fast: { providerId: entry.providerId, model: entry.model },
                  });
                  next();
                }}
              >
                Use this model
              </button>
              <button className="ghost" onClick={() => setStep('workspace')}>
                Skip for now
              </button>
            </div>
          </div>
        ) : null}

        {step === 'github' ? (
          <div className="card">
            <h3 className="card-title">Step 2 · Install the EVA GitHub App</h3>
            <p className="muted">
              Your GitHub account is connected. Install the EVA GitHub App now so EVA can list repositories, open
              pull requests, and read checks. Choose only the repositories EVA should access. Local coding still
              works without it.
            </p>
            <div className="github-install-note">
              The install opens in your browser. Return here when GitHub finishes, then continue to choose a model
              and project.
            </div>
            <div className="row">
              <button className="primary" onClick={() => void installGitHubApp()}>
                Install EVA GitHub App
              </button>
              <button onClick={next}>
                Continue
              </button>
            </div>
          </div>
        ) : null}

        {step === 'workspace' ? (
          <div className="card">
            <h3 className="card-title">Step 5 · Select a project</h3>
            <p className="muted">
              Eva gets read/write access to this directory only. Git, tests and builds run here with your existing
              toolchain.
            </p>
            {state.workspaces.length > 0 ? (
              <div className="list" style={{ marginBottom: 12 }}>
                {state.workspaces.map((workspace) => (
                  <div key={workspace.id} className="list-item">
                    <div className="grow">
                      <div className="name">{workspace.name}</div>
                      <div className="meta">{workspace.root}</div>
                    </div>
                    <Pill tone={workspace.git.isRepository ? 'ok' : 'warn'}>
                      {workspace.git.isRepository ? workspace.git.branch ?? 'git' : 'no git'}
                    </Pill>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="row">
              <button className="primary" onClick={() => void addWorkspace()}>
                Select project directory
              </button>
              <button onClick={next} disabled={state.workspaces.length === 0}>
                Continue
              </button>
            </div>
          </div>
        ) : null}

        {step === 'test' ? (
          <div className="card">
            <h3 className="card-title">Step 6 · Verify the setup</h3>
            <div className="col">
              {checks.length === 0 && checking ? <div className="hint">Running checks…</div> : null}
              {checks.map((check) => (
                <div key={check.label} className="row">
                  <Pill tone={check.ok ? 'ok' : 'warn'}>{check.ok ? 'ok' : 'attention'}</Pill>
                  <div className="grow">
                    <div>{check.label}</div>
                    <div className="hint">{check.detail}</div>
                  </div>
                </div>
              ))}
            </div>
            {error ? <div className="hint" style={{ color: 'var(--danger)', marginTop: 10 }}>{error}</div> : null}
            <div className="divider" />
            <div className="row">
              <button className="primary" onClick={() => void finish()}>
                Enter Eva
              </button>
              <button onClick={() => void runChecks()} disabled={checking}>
                Re-run checks
              </button>
            </div>
            <div className="hint" style={{ marginTop: 10 }}>
              Microphone, screen capture and accessibility permissions are requested only when you enable those
              features. Eva does not ask for them during setup.
            </div>
          </div>
        ) : null}

        <div className="row" style={{ marginTop: 14 }}>
          <button className="ghost" onClick={back} disabled={stepIndex === 0 || step === 'auth'}>
            Back
          </button>
        </div>
      </div>
    </div>
  );
}
