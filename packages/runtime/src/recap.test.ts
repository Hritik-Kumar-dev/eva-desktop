import { describe, expect, test } from 'bun:test';
import { plainSpeech, spokenRecap } from './recap.js';

describe('spoken recap', () => {
  test('says only the closing recap line', () => {
    const reply = 'I edited `src/auth/session.ts`:\n\n```ts\nconst a = 1\n```\n\n**In short:** I fixed the login bug and all tests pass.';
    expect(spokenRecap(reply)).toBe('I fixed the login bug and all tests pass.');
  });

  test('never reads paths, extensions or line numbers', () => {
    expect(plainSpeech('Updated /home/me/app/src/features/chat/ChatView.tsx:42 and apps/desktop/src/styles.css, then README.md.'))
      .toBe('Updated ChatView and styles, then README.');
  });

  test('drops symbols, links and commit hashes', () => {
    expect(plainSpeech('Pushed 9f8adf2 -> `main` & opened https://github.com/a/b/pull/1')).toBe('Pushed to main and opened a link');
  });

  test('falls back to the first sentences and stays short', () => {
    const spoken = spokenRecap(`I added the button. It works. ${'More detail follows here. '.repeat(40)}`);
    expect(spoken).toBe('I added the button. It works.');
  });

  test('has something to say for a reply that is all code', () => {
    expect(spokenRecap('```\nx\n```')).toBe('Done. The details are in the chat.');
  });
});
