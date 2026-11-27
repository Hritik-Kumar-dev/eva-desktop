import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rpc } from '../../services/ipc.js';
import { FileIcon } from './FileIcon.js';
import { baseName } from './types.js';

const LANGUAGES: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript React',
  js: 'JavaScript',
  jsx: 'JavaScript React',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  json: 'JSON',
  css: 'CSS',
  scss: 'SCSS',
  html: 'HTML',
  md: 'Markdown',
  mdx: 'Markdown',
  py: 'Python',
  rs: 'Rust',
  go: 'Go',
  java: 'Java',
  c: 'C',
  h: 'C header',
  cpp: 'C++',
  sh: 'Shell',
  yml: 'YAML',
  yaml: 'YAML',
  toml: 'TOML',
  sql: 'SQL',
};

function languageOf(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  if (dot === -1) return 'Plain text';
  return LANGUAGES[name.slice(dot + 1).toLowerCase()] ?? 'Plain text';
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function EditorPane({
  workspaceId,
  path,
  onDirtyChange,
  onSaved,
}: {
  workspaceId: string;
  path: string;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: () => void;
}): JSX.Element {
  const [content, setContent] = useState('');
  const [saved, setSaved] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [binary, setBinary] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const gutterRef = useRef<HTMLPreElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    setLoadError('');
    try {
      const result = (await rpc('file.read', { workspaceId, path })) as {
        content: string;
        binary?: boolean;
        truncated?: boolean;
      };
      setContent(result.content ?? '');
      setSaved(result.content ?? '');
      setBinary(Boolean(result.binary));
      setTruncated(Boolean(result.truncated));
      onDirtyChange(false);
    } catch (reason) {
      setLoadError(errorMessage(reason));
      setContent('');
      setSaved('');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, path, onDirtyChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = content !== saved;
  const readOnly = binary || truncated;

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const save = useCallback(async () => {
    if (!dirty || saving || readOnly) return;
    setSaving(true);
    setError('');
    try {
      await rpc('file.write', { workspaceId, path, content });
      setSaved(content);
      onDirtyChange(false);
      onSaved();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }, [content, dirty, onDirtyChange, onSaved, path, readOnly, saving, workspaceId]);

  const reload = async () => {
    if (dirty && !window.confirm('Discard unsaved changes and reload from disk?')) return;
    await load();
  };

  const gutter = useMemo(() => {
    const count = Math.max(1, content.split('\n').length);
    return Array.from({ length: count }, (_, index) => index + 1).join('\n');
  }, [content]);

  // Keeping the gutter aligned when typing adds lines below the fold.
  useEffect(() => {
    if (gutterRef.current && textareaRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  }, [content]);

  return (
    <div className="wb-editor">
      <div className="wb-file-head">
        <FileIcon name={baseName(path)} type="file" />
        <div className="wb-file-title">
          <div className="wb-file-path" title={path}>
            {path}
            {dirty ? <span className="dirty-dot" title="Unsaved changes" /> : null}
          </div>
          <div className="wb-file-sub">
            {languageOf(path)}
            {truncated ? ' · preview truncated, editing disabled' : ''}
            {binary ? ' · binary file' : ''}
          </div>
        </div>
        <span className="spacer" />
        {error ? <span className="hint danger-text">{error}</span> : null}
        <button className="ghost" onClick={() => void reload()} disabled={loading || saving}>
          Reload
        </button>
        <button
          className="primary"
          onClick={() => void save()}
          disabled={!dirty || saving || readOnly || Boolean(loadError)}
          title="Save (Ctrl/Cmd+S)"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>

      {loading ? (
        <div className="wb-message">
          <span className="spinner" />
          <span>Loading file…</span>
        </div>
      ) : loadError ? (
        <div className="wb-message">
          <span>{loadError}</span>
          <button onClick={() => void load()}>Retry</button>
        </div>
      ) : binary ? (
        <div className="wb-message">This is a binary file and cannot be shown as text.</div>
      ) : (
        <div className="wb-editor-body">
          <pre className="editor-gutter" ref={gutterRef} aria-hidden="true">
            {gutter}
          </pre>
          <textarea
            ref={textareaRef}
            className="editor-textarea"
            value={content}
            onChange={(event) => setContent(event.target.value)}
            onScroll={(event) => {
              if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                void save();
              }
            }}
            spellCheck={false}
            wrap="off"
            readOnly={readOnly}
            aria-label={`Editor for ${path}`}
          />
        </div>
      )}
    </div>
  );
}
