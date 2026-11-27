import React, { useEffect, useState } from 'react';
import { useApp } from '../../store.js';
import { configureVoiceShortcut, onEvaEvent, rpc } from '../../services/ipc.js';
import { Field } from '../../components.js';

interface Config { enabled: boolean; mode: 'auto' | 'api' | 'local'; providerId: string; localFallback: boolean; transcriptionModel: string; speechModel: string; voice: string; language: string; shortcut: string; microphone: string }
export function VoiceSettings(): JSX.Element {
  const { state } = useApp();
  const [config, setConfig] = useState<Config>();
  const [ready, setReady] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let cancelled = false; let unlisten: (() => void) | undefined;
    const refresh = async () => { const status = await rpc('voice.status', {}); if (!cancelled) { setConfig(status.config); setReady(status.localReady); setInstalling(status.state === 'installing'); } };
    void refresh().catch((e) => setError(String(e)));
    void onEvaEvent((event) => {
      if (event.type !== 'voice.state') return;
      if (event.message) setMessage(event.message);
      if (event.state === 'installing') setInstalling(true);
      if (event.state === 'idle' || event.state === 'error') { setInstalling(false); void rpc('voice.status', {}).then((status) => { if (!cancelled) setReady(status.localReady); }); }
    }).then((fn) => { if (cancelled) fn(); else unlisten = fn; });
    return () => { cancelled = true; unlisten?.(); };
  }, []);
  const run = async (action: () => Promise<unknown>) => { setBusy(true); setError(''); try { await action(); } catch (e) { setError(String(e)); } finally { setBusy(false); } };
  if (!config) return <div className="card">Loading voice settings…{error}</div>;
  const update = (patch: Partial<Config>) => setConfig({ ...config, ...patch });
  return <div className="card">
    <div className="card-title">Voice</div>
    <p className="hint">Press the shortcut once to listen and again to transcribe and send, even while EVA is minimized. EVA speaks her replies and permission requests. You can say “approve” or “deny” for a pending permission. The voice is AI generated.</p>
    <label className="row"><input type="checkbox" style={{ width: 'auto' }} checked={config.enabled} onChange={(e) => update({ enabled: e.target.checked })} />Enable voice input and spoken replies</label>
    <div className="voice-settings-grid">
      <Field label="Voice processing"><select value={config.mode} onChange={(e) => update({ mode: e.target.value as Config['mode'] })}><option value="auto">Automatic — API, then local</option><option value="api">Provider API</option><option value="local">Local — on this computer</option></select></Field>
      <Field label="Global shortcut" hint="Examples: Ctrl+Space, Ctrl+Shift+Space, Alt+V"><input value={config.shortcut} onChange={(e) => update({ shortcut: e.target.value })} /></Field>
      <Field label="Speech API provider" hint="Uses the existing provider credential. The provider must support transcription and speech endpoints."><select value={config.providerId} onChange={(e) => update({ providerId: e.target.value })}><option value="">Automatic speech-compatible provider</option>{state.providers.filter((provider) => ['openai', 'openai-compatible'].includes(provider.kind)).map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}</select></Field>
      <Field label="API voice"><input value={config.voice} onChange={(e) => update({ voice: e.target.value })} /></Field>
      <Field label="Transcription model"><input value={config.transcriptionModel} onChange={(e) => update({ transcriptionModel: e.target.value })} /></Field>
      <Field label="Speech model"><input value={config.speechModel} onChange={(e) => update({ speechModel: e.target.value })} /></Field>
      <Field label="Language" hint="Leave empty for automatic detection. Examples: en, hi."><input value={config.language} onChange={(e) => update({ language: e.target.value })} /></Field>
      <Field label="Microphone" hint="PulseAudio input name; default follows system sound settings."><input value={config.microphone} onChange={(e) => update({ microphone: e.target.value })} /></Field>
    </div>
    {config.mode === 'api' ? <label className="row"><input type="checkbox" style={{ width: 'auto' }} checked={config.localFallback} onChange={(e) => update({ localFallback: e.target.checked })} />Fall back to local speech if the API fails</label> : null}
    <div className="row wrap" style={{ marginTop: 14 }}>
      <button className="primary" disabled={busy} onClick={() => void run(async () => { await rpc('voice.configure', { config }); const result = await configureVoiceShortcut(config.shortcut, config.enabled); setMessage(config.enabled ? `Saved. ${result.shortcut} is registered through ${result.backend}.` : 'Voice disabled.'); })}>Save voice settings</button>
      <button disabled={busy || !config.enabled} onClick={() => void run(() => rpc('voice.test', {}))}>Test voice</button>
      <button disabled={installing || busy} onClick={() => void run(async () => { await rpc('voice.setupLocal', {}); setInstalling(true); })}>{installing ? 'Installing…' : ready ? 'Repair local voice' : 'Set up local voice'}</button>
    </div>
    <p className="hint">{ready ? 'Local speech is installed: multilingual Whisper transcription and Piper Lessac voice.' : 'Local setup downloads speech models and Python packages once; afterward local processing works offline. FFmpeg is required for microphone capture and playback.'}</p>
    {message ? <div className="hint" role="status">{message}</div> : null}
    {error ? <div className="hint danger-text" role="alert">{error}</div> : null}
  </div>;
}
