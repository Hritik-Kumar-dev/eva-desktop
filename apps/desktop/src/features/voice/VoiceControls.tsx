import React from 'react';
import { Icon } from '../../components/Icon.js';
import { tapVoice, voiceLabel, type Voice } from './useVoice.js';

const BUSY = new Set(['transcribing', 'installing']);

export function MicButton({ voice }: { voice: Voice }): JSX.Element {
  return (
    <>
      {voice.state === 'listening' || voice.state === 'transcribing' ? (
        <button className="text-button" onClick={() => void voice.cancel()}>Discard</button>
      ) : null}
      <button
        className={`round-button mic is-${voice.state}`}
        onClick={() => tapVoice(voice)}
        disabled={BUSY.has(voice.state) || (voice.enabled && !voice.ready) || !voice.canRecord}
        title={!voice.canRecord ? 'Install FFmpeg to use the microphone' : voiceLabel(voice)}
        aria-label={voiceLabel(voice)}
      >
        {BUSY.has(voice.state) ? <span className="spinner small" /> : <Icon name={voice.state === 'speaking' ? 'volume-off' : 'mic'} size={16} />}
      </button>
    </>
  );
}

/** The large talk button on an empty chat, plus whatever voice still needs. */
export function VoiceOrb({ voice }: { voice: Voice }): JSX.Element {
  const needsSetup = !voice.ready && voice.state !== 'installing';
  return (
    <div className="orb-block">
      <button
        className={`orb is-${voice.state}`}
        onClick={() => (needsSetup ? void voice.setUpLocal() : tapVoice(voice))}
        disabled={BUSY.has(voice.state) || !voice.canRecord}
        aria-label={needsSetup ? 'Set up voice' : voiceLabel(voice)}
      >
        <Icon name="mic" size={30} />
      </button>
      <p className="orb-label" role="status">
        {!voice.canRecord ? 'Install FFmpeg to talk to Eva.' : needsSetup ? 'Tap to set up voice' : voiceLabel(voice)}
      </p>
      {needsSetup && voice.canRecord ? <p className="orb-note">Downloads speech models once, then runs on your computer.</p> : null}
      {voice.error ? <p className="orb-note danger-text" role="alert">{voice.error}</p> : null}
    </div>
  );
}
