import { expect, test } from 'bun:test';
import { VoiceManager, speechChunks, voiceConfigSchema } from './voice.js';

test('API transcription uses the configured provider, model and credential with multipart audio', async () => {
  const config = voiceConfigSchema.parse({ enabled: true, mode: 'api', localFallback: false, providerId: 'voice-provider', transcriptionModel: 'my-transcriber', language: 'hi' });
  let endpoint = ''; let form: FormData | undefined; const observed = { authorization: '' };
  const voice = new VoiceManager('/tmp/unused-eva-voice-test', () => config, async (id) => {
    expect(id).toBe('voice-provider'); return { baseUrl: 'https://speech.example/v1/', apiKey: 'test-only-key' };
  }, () => {}, async () => {}, (async (url, init) => {
    endpoint = String(url); form = init?.body as FormData; observed.authorization = new Headers(init?.headers).get('Authorization') ?? '';
    return Response.json({ text: ' Continue the project. ' });
  }) as typeof fetch);
  expect(await voice.transcribeAudio(new Uint8Array([1, 2, 3]))).toBe('Continue the project.');
  expect(endpoint).toBe('https://speech.example/v1/audio/transcriptions');
  expect(observed.authorization).toBe('Bearer test-only-key');
  expect(form!.get('model')).toBe('my-transcriber'); expect(form!.get('language')).toBe('hi');
  expect(form!.get('file')).toBeInstanceOf(Blob);
  await voice.shutdown();
});

test('API failures are actionable and do not echo response bodies containing credentials', async () => {
  const voice = new VoiceManager('/tmp/unused-eva-voice-test', () => voiceConfigSchema.parse({ mode: 'api', localFallback: false }), async () => ({ baseUrl: 'https://speech.example/v1' }), () => {}, async () => {}, (async () => new Response('private credentials', { status: 401 })) as unknown as typeof fetch);
  await expect(voice.transcribeAudio(new Uint8Array([1]))).rejects.toThrow('API returned 401');
  await voice.shutdown();
});

test('spoken replies retain all prose while replacing code and splitting long input', () => {
  const chunks = speechChunks('Hello. ```js\nconst value = 1;\n``` ' + 'More explanation. '.repeat(700));
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((chunk) => chunk.length <= 2500)).toBe(true);
  expect(chunks.join(' ')).toContain('Code is shown in the chat.');
  expect(chunks.join(' ')).not.toContain('const value');
  expect(chunks.join(' ').match(/More explanation/g)).toHaveLength(700);
});
