import { mkdir, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { EvaEvent } from '@eva/shared';

export const voiceConfigSchema = z.object({
  enabled: z.boolean().default(false), mode: z.enum(['auto', 'api', 'local']).default('auto'),
  providerId: z.string().default(''), localFallback: z.boolean().default(true),
  transcriptionModel: z.string().min(1).default('whisper-1'), speechModel: z.string().min(1).default('gpt-4o-mini-tts'),
  voice: z.string().min(1).default('coral'), language: z.string().default(''),
  shortcut: z.string().min(1).max(80).default('Ctrl+Space'), microphone: z.string().min(1).default('default'),
}).strict();
export type VoiceConfig = z.infer<typeof voiceConfigSchema>;
export interface VoiceTarget { workspaceId: string; conversationId?: string }
export interface SpeechProvider { baseUrl: string; apiKey?: string }

const IS_WINDOWS = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

/** Path to a virtual-environment executable (bin/ on POSIX, Scripts/ on Windows). */
function venvBin(venv: string, name: string): string {
  return IS_WINDOWS
    ? path.join(venv, 'Scripts', `${name}.exe`)
    : path.join(venv, 'bin', name);
}

function systemPython(): string {
  return IS_WINDOWS ? 'python' : 'python3';
}

/** FFmpeg input flags for the default (or configured) capture device. */
function captureAudioArgs(microphone: string): string[] {
  if (IS_WINDOWS) {
    return ['-f', 'dshow', '-i', `audio=${microphone}`];
  }
  if (IS_MAC) {
    return ['-f', 'avfoundation', '-i', microphone === 'default' ? ':0' : microphone];
  }
  return ['-f', 'pulse', '-i', microphone];
}

const PYTHON_WORKER = `import sys, json
from faster_whisper import WhisperModel
if sys.argv[1] == 'setup':
    from faster_whisper.utils import download_model
    download_model('base', output_dir=sys.argv[2])
    print(json.dumps({'ready': True}))
else:
    model = WhisperModel(sys.argv[2], device='cpu', compute_type='int8')
    segments, info = model.transcribe(sys.argv[1], beam_size=5, vad_filter=True, language=sys.argv[3] or None)
    print(json.dumps({'text': ' '.join(s.text.strip() for s in segments).strip(), 'language': info.language}))
`;

export function speechText(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' Code is shown in the chat. ').replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, '').replace(/[`#*_>|]/g, '').replace(/\s+/g, ' ').trim();
}
export function speechChunks(text: string): string[] {
  const chunks: string[] = []; let remaining = speechText(text);
  while (remaining.length) {
    let cut = Math.min(2500, remaining.length);
    if (cut < remaining.length) { const boundary = remaining.lastIndexOf(' ', cut); if (boundary > 500) cut = boundary; }
    chunks.push(remaining.slice(0, cut)); remaining = remaining.slice(cut).trimStart();
  }
  return chunks;
}

export class VoiceManager {
  private recording?: { process: Bun.Subprocess; file: string; directory: string; target: VoiceTarget };
  private converting = false;
  private captureStarting = false;
  private captureAbort?: AbortController;
  private playback?: Bun.Subprocess;
  private speechAbort?: AbortController;
  private speechQueue = Promise.resolve();
  private speechGeneration = 0;
  private setupPromise?: Promise<void>;
  private setupAbort?: AbortController;
  private state = 'idle';
  private message = '';
  private windowsDevice?: string;
  private closed = false;
  private readonly directory: string;
  constructor(dataDir: string, private getConfig: () => VoiceConfig,
    private provider: (id: string) => Promise<SpeechProvider>, private emit: (event: EvaEvent) => void,
    private transcript: (target: VoiceTarget, text: string) => Promise<void>, private fetchImpl: typeof fetch = fetch) {
    this.directory = path.join(dataDir, 'voice');
  }
  private status(state: string, message = '') {
    this.state = state; this.message = message;
    this.emit({ type: 'voice.state', state, message });
  }
  async getStatus() {
    const exists = (file: string) => access(file).then(() => true, () => false);
    return { state: this.state, message: this.message, config: this.getConfig(),
      localReady: await exists(path.join(this.directory, 'ready')), recordingAvailable: Boolean(Bun.which('ffmpeg')), playbackAvailable: Boolean(Bun.which('ffplay')) };
  }
  private async command(argv: string[], options: { input?: string; signal?: AbortSignal; timeout?: number } = {}) {
    const child = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe', stdin: options.input !== undefined ? 'pipe' : 'ignore',
      env: { ...process.env, HF_HUB_DISABLE_PROGRESS_BARS: '1' } });
    if (options.input !== undefined && child.stdin && typeof child.stdin !== 'number') { child.stdin.write(options.input); child.stdin.end(); }
    const stop = () => child.kill();
    options.signal ??= this.setupPromise ? this.setupAbort?.signal : undefined;
    options.signal?.addEventListener('abort', stop, { once: true });
    if (options.signal?.aborted) stop();
    const timer = setTimeout(stop, options.timeout ?? 120_000);
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (options.signal?.aborted) throw new Error('Voice operation cancelled');
      if (code !== 0) throw new Error(`${path.basename(argv[0]!)} failed: ${stderr.slice(-700) || `exit ${code}`}`);
      return stdout;
    } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', stop); }
  }
  setupLocal(): void {
    if (this.setupPromise) return;
    this.setupAbort = new AbortController();
    this.setupPromise = this.installLocal().catch((e) => this.status('error', String(e))).finally(() => { this.setupPromise = undefined; });
  }
  private async installLocal() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await rm(path.join(this.directory, 'ready'), { force: true });
    this.status('installing', 'Installing local speech engines…');
    const venv = path.join(this.directory, 'python');
    const python = venvBin(venv, 'python');
    const environmentExists = await access(python).then(() => true, () => false);
    if (Bun.which('uv')) {
      if (!environmentExists) await this.command(['uv', 'venv', '--python', '3.12', venv], { timeout: 180_000 });
      await this.command(['uv', 'pip', 'install', '--python', python, 'faster-whisper==1.2.1', 'av==16.0.1', 'piper-tts>=1.3,<2'], { timeout: 600_000 });
    } else {
      if (!environmentExists) await this.command([systemPython(), '-m', 'venv', venv]);
      await this.command([python, '-m', 'pip', 'install', 'faster-whisper==1.2.1', 'av==16.0.1', 'piper-tts>=1.3,<2'], { timeout: 600_000 });
    }
    await writeFile(path.join(this.directory, 'transcribe.py'), PYTHON_WORKER, { mode: 0o600 });
    this.status('installing', 'Downloading multilingual Whisper and a local voice…');
    await this.command([python, path.join(this.directory, 'transcribe.py'), 'setup', path.join(this.directory, 'whisper-base')], { timeout: 600_000 });
    for (const suffix of ['.onnx', '.onnx.json']) {
      const response = await this.fetchImpl(`https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium${suffix}`, { signal: AbortSignal.any([this.setupAbort!.signal, AbortSignal.timeout(300_000)]) });
      if (!response.ok) throw new Error(`Voice download failed (${response.status})`);
      await writeFile(path.join(this.directory, `lessac${suffix}`), new Uint8Array(await response.arrayBuffer()), { mode: 0o600 });
    }
    await writeFile(path.join(this.directory, 'ready'), 'Whisper base multilingual; Piper Lessac medium\n', { mode: 0o600 });
    this.status('idle', 'Local voice is ready.');
  }
  /** Windows (dshow) has no "default" capture alias, so resolve the first device. */
  private async windowsMicrophone(): Promise<string> {
    if (this.windowsDevice) return this.windowsDevice;
    let output = '';
    try {
      const child = Bun.spawn(['ffmpeg', '-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
        { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
      output = await new Response(child.stderr).text().catch(() => '');
      await child.exited;
    } catch { return 'default'; }
    const section = output.split('DirectShow audio devices')[1] ?? '';
    const device = section.match(/"([^"]+)"/)?.[1];
    if (device) this.windowsDevice = device;
    return device ?? 'default';
  }
  async toggle(target: VoiceTarget) {
    if (!this.getConfig().enabled) throw new Error('Enable voice in Settings first.');
    if (this.recording) return this.finishRecording();
    if (this.converting || this.captureStarting) return;
    if (this.setupPromise) throw new Error('Local voice is still installing.');
    this.captureStarting = true;
    try {
      await this.stopSpeaking();
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const directory = await mkdtemp(path.join(this.directory, 'capture-'));
      const file = path.join(directory, 'input.wav');
      let child: Bun.Subprocess;
      const configuredMicrophone = this.getConfig().microphone;
      const microphone = IS_WINDOWS && configuredMicrophone === 'default'
        ? await this.windowsMicrophone()
        : configuredMicrophone;
      try {
        child = Bun.spawn(['ffmpeg', '-hide_banner', '-loglevel', 'error', ...captureAudioArgs(microphone),
          '-ac', '1', '-ar', '16000', '-t', '120', '-y', file], { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
      } catch (e) { await rm(directory, { recursive: true, force: true }); throw new Error(`Microphone recording needs FFmpeg with audio-capture support: ${String(e)}`); }
      this.recording = { process: child, file, directory, target };
      this.status('listening', 'Listening. Press the shortcut again to send.');
      void child.exited.then(() => {
        if (this.recording?.process === child) void this.finishRecording().catch((e) => this.status('error', String(e)));
      });
    } finally { this.captureStarting = false; }
  }
  private async finishRecording() {
    const recording = this.recording; if (!recording) return;
    this.recording = undefined; this.converting = true;
    const controller = new AbortController(); this.captureAbort = controller;
    this.status('transcribing', 'Transcribing…');
    try {
      await this.stopCapture(recording.process);
      const audio = await readFile(recording.file).catch(() => { throw new Error('Could not record the microphone. Check your sound input device.'); });
      if (audio.length < 3200) throw new Error('No audio recorded. Check your microphone and try again.');
      const text = await this.transcribeAudio(audio, controller.signal);
      if (controller.signal.aborted || this.closed) return;
      this.status('idle', text ? 'Transcribed.' : 'No speech detected.');
      if (text) await this.transcript(recording.target, text);
    } catch (error) { if (!controller.signal.aborted) this.status('error', error instanceof Error ? error.message : String(error)); }
    finally { this.converting = false; this.captureAbort = undefined; await rm(recording.directory, { recursive: true, force: true }); }
  }
  /** Stop FFmpeg cleanly so the WAV header is finalized on every OS. */
  private async stopCapture(process: Bun.Subprocess): Promise<void> {
    try {
      if (process.stdin && typeof process.stdin !== 'number') {
        process.stdin.write('q');
        process.stdin.end();
      } else {
        process.kill('SIGINT');
      }
    } catch {
      process.kill();
    }
    await process.exited;
  }
  async transcribeAudio(audio: Uint8Array, signal = new AbortController().signal): Promise<string> {
    const config = this.getConfig();
    const local = async () => {
      await access(path.join(this.directory, 'ready')).catch(() => { throw new Error('Set up local voice in Settings to download speech models.'); });
      const dir = await mkdtemp(path.join(this.directory, 'transcribe-'));
      try {
        const file = path.join(dir, 'input.wav'); await writeFile(file, audio, { mode: 0o600 });
        const output = await this.command([venvBin(path.join(this.directory, 'python'), 'python'), path.join(this.directory, 'transcribe.py'), file, path.join(this.directory, 'whisper-base'), config.language], { signal });
        return String(JSON.parse(output.trim()).text ?? '').trim();
      } finally { await rm(dir, { recursive: true, force: true }); }
    };
    if (config.mode === 'local') return local();
    try {
      const provider = await this.provider(config.providerId);
      const form = new FormData(); form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'voice.wav');
      form.append('model', config.transcriptionModel); form.append('response_format', 'json');
      if (config.language) form.append('language', config.language);
      const response = await this.fetchImpl(`${provider.baseUrl.replace(/\/$/, '')}/audio/transcriptions`, { method: 'POST', headers: provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}, body: form, signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) });
      if (!response.ok) throw new Error(`Speech transcription API returned ${response.status}. Check the voice provider and model in Settings.`);
      return String((await response.json() as { text?: string }).text ?? '').trim();
    } catch (error) {
      if (signal.aborted || !(config.mode === 'auto' || config.localFallback)) throw error;
      return local();
    }
  }
  speak(text: string) {
    if (!this.getConfig().enabled || this.closed) return;
    const generation = this.speechGeneration;
    this.speechQueue = this.speechQueue.then(async () => {
      if (generation !== this.speechGeneration || this.recording || this.closed) return;
      const controller = new AbortController(); this.speechAbort = controller;
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        for (const chunk of speechChunks(text)) {
          if (controller.signal.aborted || generation !== this.speechGeneration) break;
          const directory = await mkdtemp(path.join(this.directory, 'speech-'));
          try {
            this.status('speaking');
            const file = await this.synthesize(chunk, directory, controller.signal);
            if (controller.signal.aborted) break;
            const player = Bun.spawn(['ffplay', '-nodisp', '-autoexit', '-loglevel', 'error', file], { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' });
            this.playback = player;
            if (await player.exited !== 0 && !controller.signal.aborted) throw new Error('Audio playback failed. Check your sound output device.');
            this.playback = undefined;
          } finally { await rm(directory, { recursive: true, force: true }); }
        }
        if (this.state === 'speaking') this.status('idle');
      } catch (error) { if (!controller.signal.aborted) this.status('error', error instanceof Error ? error.message : String(error)); }
      finally { this.speechAbort = undefined; }
    });
  }
  private async synthesize(text: string, directory: string, signal: AbortSignal) {
    const config = this.getConfig(); const file = path.join(directory, 'speech.wav');
    const local = async () => {
      await access(path.join(this.directory, 'ready')).catch(() => { throw new Error('Set up local voice in Settings to download speech models.'); });
      await this.command([venvBin(path.join(this.directory, 'python'), 'piper'), '-m', path.join(this.directory, 'lessac.onnx'), '-f', file], { input: text, signal });
      return file;
    };
    if (config.mode === 'local') return local();
    try {
      const provider = await this.provider(config.providerId);
      const response = await this.fetchImpl(`${provider.baseUrl.replace(/\/$/, '')}/audio/speech`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}) },
        body: JSON.stringify({ model: config.speechModel, voice: config.voice, input: text, response_format: 'wav' }), signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) });
      if (!response.ok) throw new Error(`Speech generation API returned ${response.status}. Check the voice provider and model in Settings.`);
      await writeFile(file, new Uint8Array(await response.arrayBuffer()), { mode: 0o600 }); return file;
    } catch (error) { if (signal.aborted || !(config.mode === 'auto' || config.localFallback)) throw error; return local(); }
  }
  async stopSpeaking() {
    this.speechGeneration++; this.speechAbort?.abort();
    const player = this.playback; this.playback = undefined;
    if (player) { player.kill(); await player.exited; }
    if (this.state === 'speaking') this.status('idle');
  }
  async cancel() {
    await this.stopSpeaking(); this.captureAbort?.abort();
    const recording = this.recording; this.recording = undefined;
    if (recording) { await this.stopCapture(recording.process); await rm(recording.directory, { recursive: true, force: true }); }
    this.status('idle');
  }
  async shutdown() { this.closed = true; this.setupAbort?.abort(); await this.cancel(); await Promise.allSettled([this.speechQueue, this.setupPromise]); }
}
