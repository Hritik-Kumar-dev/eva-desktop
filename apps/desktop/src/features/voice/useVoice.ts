import { useCallback, useEffect, useState } from 'react';
import { onEvaEvent, rpc } from '../../services/ipc.js';

export type VoiceState = 'idle' | 'listening' | 'transcribing' | 'speaking' | 'installing' | 'error';

interface VoiceStatus {
  state: VoiceState;
  message: string;
  config: { enabled: boolean; mode: 'auto' | 'api' | 'local'; providerId: string };
  localReady: boolean;
  recordingAvailable: boolean;
  playbackAvailable: boolean;
}

/** Voice as the whole window sees it: one state, shared by the orb, mic and header. */
export function useVoice() {
  const [status, setStatus] = useState<VoiceStatus>();
  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    try {
      setStatus((await rpc('voice.status', {})) as VoiceStatus);
    } catch {
      // The runtime reports its own connection errors.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void onEvaEvent((event) => {
      if (event.type !== 'voice.state') return;
      const state = event.state as VoiceState;
      setError(state === 'error' ? event.message ?? 'Voice failed.' : '');
      setStatus((current) => (current ? { ...current, state, message: event.message ?? '' } : current));
      // Finishing an install changes what is ready, not just the state.
      if (state === 'idle') void refresh();
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    window.addEventListener('eva-voice-config', refresh);
    void refresh();
    return () => {
      cancelled = true;
      unlisten?.();
      window.removeEventListener('eva-voice-config', refresh);
    };
  }, [refresh]);

  const run = async (action: () => Promise<unknown>) => {
    setError('');
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
    // Every mic and header button reads the same settings.
    window.dispatchEvent(new Event('eva-voice-config'));
  };
  const configure = (patch: Record<string, unknown>) =>
    rpc('voice.configure', { config: { ...status?.config, ...patch } });

  const state = status?.state ?? 'idle';
  const enabled = Boolean(status?.config.enabled);
  /** Something that can turn speech into text exists. */
  const ready = Boolean(status && (status.localReady || (status.config.mode !== 'local' && status.config.providerId)));

  return {
    state,
    enabled,
    ready,
    error,
    message: status?.message ?? '',
    canRecord: status?.recordingAvailable ?? true,
    canPlay: status?.playbackAvailable ?? true,
    toggle: () => run(async () => {
      if (!enabled) await configure({ enabled: true });
      await rpc('voice.toggle', {});
    }),
    setEnabled: (value: boolean) => run(() => configure({ enabled: value })),
    setUpLocal: () => run(async () => {
      await configure({ enabled: true, mode: 'local' });
      await rpc('voice.setupLocal', {});
    }),
    stopSpeaking: () => run(() => rpc('voice.stopSpeaking', {})),
    cancel: () => run(() => rpc('voice.cancel', {})),
  };
}

export type Voice = ReturnType<typeof useVoice>;

export function voiceLabel(voice: Voice): string {
  switch (voice.state) {
    case 'listening': return 'Listening. Tap again to send.';
    case 'transcribing': return 'Writing down what you said…';
    case 'speaking': return 'Speaking. Tap to stop.';
    case 'installing': return voice.message || 'Setting up voice…';
    default: return 'Tap to talk';
  }
}

/** What a tap on the orb or mic does right now. */
export function tapVoice(voice: Voice): void {
  if (voice.state === 'speaking') void voice.stopSpeaking();
  else if (voice.state !== 'transcribing' && voice.state !== 'installing') void voice.toggle();
}
