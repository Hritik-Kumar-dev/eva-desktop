import React, { useEffect, useState } from 'react';
import { onEvaEvent, rpc } from '../../services/ipc.js';

export function VoiceControls(): JSX.Element {
  const [status, setStatus] = useState('idle');
  const [message, setMessage] = useState('');
  useEffect(() => {
    let cancelled = false; let unlisten: (() => void) | undefined;
    void onEvaEvent((event) => {
      if (event.type === 'voice.state') { setStatus(event.state); setMessage(event.message ?? ''); }
    }).then((fn) => { if (cancelled) fn(); else unlisten = fn; });
    void rpc('voice.status', {}).then((value) => { if (!cancelled) { setStatus(value.state); setMessage(value.message); } }).catch(() => {});
    return () => { cancelled = true; unlisten?.(); };
  }, []);
  const listening = status === 'listening';
  const transcribing = status === 'transcribing';
  const installing = status === 'installing';
  const busy = transcribing || installing;
  const label = listening ? 'Listening…' : transcribing ? 'Transcribing…' : installing ? 'Preparing…' : 'Talk';
  const hint = message || (listening ? 'Press your voice shortcut or this button again to send.' : transcribing ? 'Turning your recording into text.' : installing ? 'Setting up local speech engines.' : 'Press your voice shortcut to start or stop listening');
  return <div className={`voice-controls ${listening ? 'listening' : ''}`}>
    <button className={`voice-talk ${listening ? 'primary is-listening' : ''} ${busy ? 'is-busy' : ''}`}
      onClick={() => void rpc('voice.toggle', {}).catch((e) => { setStatus('error'); setMessage(String(e)); })}
      disabled={busy} title={hint}
      aria-label={listening ? 'Stop listening and send' : transcribing ? 'Transcribing voice input' : installing ? 'Preparing local voice' : 'Start voice input'}
      aria-pressed={listening} aria-busy={busy}>
      {busy
        ? <span className="spinner small" aria-hidden="true" />
        : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/></svg>}
      <span className="voice-talk-label">{label}</span>
      {listening ? <span className="voice-recording-dot" aria-hidden="true" /> : null}
    </button>
    {status === 'speaking' ? <button onClick={() => void rpc('voice.stopSpeaking', {})} aria-label="Stop speaking">Mute reply</button> : null}
    {listening || transcribing ? <button onClick={() => void rpc('voice.cancel', {})} aria-label={listening ? 'Discard the recording' : 'Cancel transcription'}>Cancel</button> : null}
    {status === 'error' ? <span className="voice-error" role="alert" title={message}>{message}</span> : null}
    <span className="sr-only" role="status" aria-live="polite">{listening || busy ? label : ''}</span>
  </div>;
}
