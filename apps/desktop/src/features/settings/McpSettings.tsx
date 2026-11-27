import React, { useEffect, useState } from 'react';
import { rpc } from '../../services/ipc.js';
import { Field } from '../../components.js';

interface Server { id: string; name: string; transport: string; command?: string; args: string[]; url?: string; cwd?: string; enabled: boolean; status: string; tools: string[]; error?: string }
export function McpSettings(): JSX.Element {
  const [servers, setServers] = useState<Server[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = async () => setServers((await rpc('mcp.list', {})).servers);
  useEffect(() => { void refresh().catch((e) => setError(String(e))); }, []);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await action(); await refresh(); } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return <div className="card">
    <div className="card-title">MCP integrations</div>
    <p className="hint">Website automation is built in: EVA shares the Browser tab with you. Connect additional MCP tools using local commands, Streamable HTTP, or SSE. Environment variables and authorization headers are kept in your keyring.</p>
    {servers.map((server) => <div key={server.id} className="mcp-server">
      <div className="row wrap"><strong>{server.name}</strong><span className="muted">{server.status} · {server.tools.length} tools</span><span className="spacer" />
        <button disabled={busy || !server.enabled} onClick={() => void run(() => rpc('mcp.connect', { id: server.id }))}>Connect</button>
        <button disabled={busy} onClick={() => void run(() => rpc('mcp.save', { config: { id: server.id, name: server.name, transport: server.transport, command: server.command, args: server.args, url: server.url, cwd: server.cwd, enabled: !server.enabled } }))}>{server.enabled ? 'Disable' : 'Enable'}</button>
        <button disabled={busy} onClick={() => void run(() => rpc('mcp.remove', { id: server.id }))}>Remove</button>
      </div>
      {server.error ? <div className="hint danger-text">{server.error}</div> : null}
      {server.tools.length ? <details><summary className="hint">Available tools</summary><p className="mono hint">{server.tools.join(', ')}</p></details> : null}
    </div>)}
    <Field label="Add or update servers (JSON)" hint="Paste an mcpServers object, or a single config with name and command or url. Saving the same name updates it. Set transport to sse for legacy servers.">
      <textarea rows={5} className="mono" aria-label="MCP server configuration" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={'{"mcpServers":{"my-server":{"command":"npx","args":["-y","your-mcp-package"]}}}'} spellCheck={false} />
    </Field>
    {error ? <div className="hint danger-text" role="alert">{error}</div> : null}
    <button disabled={busy || !draft.trim()} onClick={() => void run(async () => {
      const parsed = JSON.parse(draft);
      const configs = parsed.mcpServers ? Object.entries(parsed.mcpServers).map(([name, value]) => ({ ...(value as object), name })) : [parsed];
      for (const config of configs) await rpc('mcp.save', { config: { ...config, transport: config.transport ?? (config.url ? 'http' : 'stdio') } });
      setDraft('');
    })}>{busy ? 'Connecting…' : 'Save integrations'}</button>
  </div>;
}
