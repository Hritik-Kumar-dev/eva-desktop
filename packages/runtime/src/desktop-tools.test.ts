import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserManager } from './browser.js';
import { TerminalManager } from './terminal.js';
import { WorkspaceManager } from './workspace.js';

test('PTY supports interactive input, resize, and project session reuse', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eva-terminal-'));
  let output = '';
  const terminals = new TerminalManager((event) => { if (event.type === 'terminal.output') output += event.data; });
  try {
    const workspace = await new WorkspaceManager().add(root);
    const session = terminals.open(workspace, 87, 29);
    terminals.write(session.id, "printf 'EVA_PTY:'; test -t 0 && printf 'yes'; printf '\\n'; stty size\n");
    const deadline = Date.now() + 5000;
    while (!output.includes('29 87') && Date.now() < deadline) await Bun.sleep(30);
    expect(output).toContain('EVA_PTY:yes');
    expect(output).toContain('29 87');
    expect(terminals.open(workspace).id).toBe(session.id);
    terminals.resize(session.id, 90, 31);
    terminals.write(session.id, 'stty size\n');
    while (!output.includes('31 90') && Date.now() < deadline) await Bun.sleep(30);
    expect(output).toContain('31 90');
  } finally { await terminals.shutdown(); await rm(root, { recursive: true, force: true }); }
}, 10_000);

test.skipIf(!Bun.which('google-chrome') && !Bun.which('chromium'))('embedded browser navigates, renders, types and clicks in the same agent session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eva-browser-'));
  const server = Bun.serve({ port: 0, fetch: () => new Response('<title>EVA browser test</title><label>Name <input aria-label="Name"></label><button onclick="document.querySelector(\'output\').textContent=document.querySelector(\'input\').value">Apply</button><output></output>', { headers: { 'Content-Type': 'text/html' } }) });
  const browser = new BrowserManager(root);
  try {
    await browser.action('project', 'navigate', { url: `http://127.0.0.1:${server.port}` });
    let snapshot: any;
    for (let i = 0; i < 40; i++) { snapshot = await browser.snapshot('project', false); if (snapshot.content.elements.length) break; await Bun.sleep(50); }
    expect(snapshot.title).toBe('EVA browser test');
    expect(snapshot.content.elements[0].tag).toBe('input');
    await browser.action('project', 'fill', { ref: 0, text: 'Eva works' });
    await browser.action('project', 'click', { ref: 1 });
    expect((await browser.snapshot('project', false) as any).content.text).toContain('Eva works');
    expect((await browser.snapshot('project') as any).image).toStartWith('data:image/jpeg;base64,');
    const other = await browser.snapshot('other-project', false);
    expect(other.tabId).not.toBe(snapshot.tabId);
    expect(other.url).toBe('about:blank');
  } finally { await browser.shutdown(); server.stop(true); await rm(root, { recursive: true, force: true }); }
}, 30_000);
