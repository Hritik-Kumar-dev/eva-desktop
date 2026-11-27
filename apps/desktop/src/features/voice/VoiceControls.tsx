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
  return <div className={`voice-controls ${listening ? 'listening' : ''}`}>
    <button className={listening ? 'primary' : ''} onClick={() => void rpc('voice.toggle', {}).catch((e) => { setStatus('error'); setMessage(String(e)); })}
      disabled={status === 'transcribing' || status === 'installing'} title={message || 'Press your voice shortcut to start or stop listening'} aria-label={listening ? 'Stop listening and send' : 'Start voice input'}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/></svg>
      {listening ? 'Listening…' : status === 'transcribing' ? 'Transcribing…' : 'Talk'}
    </button>
    {status === 'speaking' ? <button onClick={() => void rpc('voice.stopSpeaking', {})} aria-label="Stop speaking">Mute reply</button> : null}
    {listening || status === 'transcribing' ? <button onClick={() => void rpc('voice.cancel', {})}>Cancel</button> : null}
    {status === 'error' ? <span className="voice-error" role="alert" title={message}>{message}</span> : null}
  </div>;
}
