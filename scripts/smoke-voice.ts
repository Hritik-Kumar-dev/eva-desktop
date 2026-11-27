import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EvaDatabase } from '../packages/database/src/database.js';
import { SecretToolStore } from '../packages/runtime/src/secrets.js';
import { VoiceManager, voiceConfigSchema } from '../packages/runtime/src/voice.js';

const dataDir = process.env.EVA_DATA_DIR ?? path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local/share'), 'dev.eva.desktop');
const temporary = await mkdtemp(path.join(os.tmpdir(), 'eva-voice-smoke-'));
const db = new EvaDatabase(path.join(dataDir, 'eva.sqlite'));
const provider = db.listProviders().find((provider) => provider.kind === 'openai' && provider.enabled);
const secrets = new SecretToolStore();
let config = voiceConfigSchema.parse({ enabled: true, mode: 'local', localFallback: false });
const voice = new VoiceManager(dataDir, () => config, async () => {
  if (!provider) throw new Error('No OpenAI provider configured for the API smoke test');
  return { baseUrl: provider.baseUrl, apiKey: await secrets.get(`provider.${provider.id}`) ?? undefined };
}, (event) => { if (event.type === 'voice.state') console.log(`${config.mode}: ${event.state}${event.message ? ` — ${event.message}` : ''}`); }, async () => {});
try {
  const clip = path.join(temporary, 'sample.wav');
  const piper = Bun.spawn([path.join(dataDir, 'voice/python/bin/piper'), '-m', path.join(dataDir, 'voice/lessac.onnx'), '-f', clip], { stdin: 'pipe', stdout: 'ignore', stderr: 'pipe' });
  piper.stdin.write('My project is Eva Desktop. Please continue our work.'); piper.stdin.end();
  const stderr = await new Response(piper.stderr).text();
  if (await piper.exited !== 0) throw new Error(stderr);
  const audio = new Uint8Array(await Bun.file(clip).arrayBuffer());
  const modes = provider ? ['local', 'api'] as const : ['local'] as const;
  for (const mode of modes) {
    config = { ...config, mode };
    const text = await voice.transcribeAudio(audio);
    console.log(`${mode} transcription: ${text}`);
    if (!/project/i.test(text) || !/continue/i.test(text)) throw new Error(`${mode} transcription lost the sample's meaning`);
    voice.speak('Voice verification complete. I am ready to continue your project.');
    await Bun.sleep(100);
    const deadline = Date.now() + 90_000;
    while ((await voice.getStatus()).state === 'speaking' && Date.now() < deadline) await Bun.sleep(100);
    const status = await voice.getStatus();
    if (status.state !== 'idle') throw new Error(status.message || `${mode} playback timed out`);
    console.log(`${mode} speech and playback: passed`);
  }
  if (!provider) console.log('API smoke skipped: no OpenAI provider configured.');
} finally { await voice.shutdown(); db.close(); await rm(temporary, { recursive: true, force: true }); }
