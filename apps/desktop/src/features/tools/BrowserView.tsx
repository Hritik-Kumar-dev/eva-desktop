import React, { useEffect, useRef, useState } from 'react';
import { rpc } from '../../services/ipc.js';

interface Snapshot { image?: string; url: string; title: string; tabId: string; width: number; height: number; dialog?: string; tabs: Array<{ id: string; title: string; url: string }> }
export function BrowserView({ workspaceId }: { workspaceId: string }): JSX.Element {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  const editing = useRef(false);
  const addressDirty = useRef(false);
  const queue = useRef(Promise.resolve());
  useEffect(() => {
    let cancelled = false; let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const next = await rpc('browser.snapshot', { workspaceId });
        if (cancelled) return;
        setSnapshot(next);
        if (!editing.current && !addressDirty.current) setAddress(next.url === 'about:blank' ? '' : next.url);
      } catch (e) { if (!cancelled) setError(String(e)); }
      if (!cancelled) timer = setTimeout(() => void update(), 650);
    };
    void update(); return () => { cancelled = true; clearTimeout(timer); };
  }, [workspaceId]);
  const act = (action: string, args: Record<string, unknown> = {}) => {
    if (['navigate', 'back', 'forward', 'select-tab', 'new-tab', 'close-tab'].includes(action)) addressDirty.current = false;
    queue.current = queue.current.then(async () => { await rpc('browser.action', { workspaceId, action, args }); setError(''); })
      .catch((e) => setError(String(e)));
  };
  return <div className="browser-view">
    <div className="browser-tabs">
      {snapshot?.tabs.map((tab) => <div key={tab.id} className={snapshot.tabId === tab.id ? 'selected' : ''}>
        <button className="truncate" onClick={() => act('select-tab', { tabId: tab.id })} title={tab.url}>{tab.title}</button>
        <button aria-label={`Close ${tab.title}`} onClick={() => act('close-tab', { tabId: tab.id })}>×</button>
      </div>)}
      <button onClick={() => act('new-tab')} aria-label="New browser tab">+</button>
    </div>
    <form className="tools-toolbar" onSubmit={(event) => { event.preventDefault(); editing.current = false; if (address.trim()) act('navigate', { url: address.trim() }); }}>
      <button type="button" onClick={() => act('back')} aria-label="Back">←</button>
      <button type="button" onClick={() => act('forward')} aria-label="Forward">→</button>
      <button type="button" onClick={() => act('reload')} aria-label="Reload">↻</button>
      <input aria-label="Website address" placeholder="Enter a website URL" value={address} onChange={(e) => { addressDirty.current = true; setAddress(e.target.value); }} onFocus={() => { editing.current = true; }} onBlur={() => { editing.current = false; }} />
      <button type="submit" disabled={!address.trim()}>Go</button>
    </form>
    {error ? <div className="tools-error" role="alert">{error}</div> : null}
    {snapshot?.dialog ? <div className="tools-toolbar"><span>{snapshot.dialog}</span><button onClick={() => act('dialog', { accept: true })}>OK</button><button onClick={() => act('dialog', { accept: false })}>Cancel</button></div> : null}
    <div className="browser-viewport" tabIndex={0} aria-label="Interactive browser page. Click to focus, then type or paste."
      onPaste={(event) => { event.preventDefault(); act('text', { text: event.clipboardData.getData('text') }); }}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') return;
        event.preventDefault(); event.stopPropagation();
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) act('text', { text: event.key });
        else if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) act('key', { key: event.key, modifiers: (event.altKey ? 1 : 0) + (event.ctrlKey ? 2 : 0) + (event.metaKey ? 4 : 0) + (event.shiftKey ? 8 : 0) });
      }}>
      {snapshot?.image ? <img src={snapshot.image} alt={snapshot.title || 'Browser page'} draggable={false}
        onClick={(event) => { event.currentTarget.parentElement?.focus(); const rect = event.currentTarget.getBoundingClientRect(); act('click', { x: (event.clientX - rect.left) * snapshot.width / rect.width, y: (event.clientY - rect.top) * snapshot.height / rect.height }); }}
        onWheel={(event) => { const rect = event.currentTarget.getBoundingClientRect(); act('scroll', { x: (event.clientX - rect.left) * snapshot.width / rect.width, y: (event.clientY - rect.top) * snapshot.height / rect.height, deltaX: event.deltaX, deltaY: event.deltaY }); }} /> : <div className="muted" style={{ padding: 24 }}>Starting browser…</div>}
    </div>
    <div className="tools-status">{snapshot?.url === 'about:blank' ? 'Enter a URL to browse. EVA can use this same browser.' : snapshot?.url}</div>
  </div>;
}
