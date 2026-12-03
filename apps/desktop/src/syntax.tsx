import React from 'react';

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

export function languageOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot === -1) return 'Plain text';
  return LANGUAGES[name.slice(dot + 1).toLowerCase()] ?? 'Plain text';
}

const KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
  'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of',
  'private', 'protected', 'public', 'readonly', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
  'def', 'elif', 'except', 'lambda', 'not', 'or', 'and', 'pass', 'raise', 'None', 'True', 'False',
  'fn', 'mut', 'pub', 'struct', 'enum', 'impl', 'use', 'match', 'mod', 'crate', 'where',
]);

const HASH_COMMENT_LANGUAGES = new Set(['sh', 'bash', 'shell', 'py', 'python', 'yaml', 'yml', 'toml', 'ruby', 'rb']);

function classifyToken(token: string, language: string): string {
  if (token.startsWith('//') || token.startsWith('/*')) return 'tok-comment';
  if (token.startsWith('#') && HASH_COMMENT_LANGUAGES.has(language)) return 'tok-comment';
  if (token.startsWith('"') || token.startsWith("'") || token.startsWith('`')) return 'tok-string';
  if (/^\d/.test(token)) return 'tok-number';
  if (KEYWORDS.has(token)) return 'tok-keyword';
  return '';
}

const TOKEN_PATTERN =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b)/g;

/** Lightweight, dependency-free syntax highlighting for code and diff lines. */
export function highlightCode(code: string, language: string): React.ReactNode {
  const lang = language.toLowerCase();
  if (lang === 'diff' || /^diff --git /m.test(code)) {
    return code.split('\n').map((line, index) => (
      <span
        key={index}
        className={`code-line ${line.startsWith('+') ? 'line-add' : line.startsWith('-') ? 'line-del' : line.startsWith('@@') ? 'line-hunk' : ''}`}
      >
        {line || ' '}
        {'\n'}
      </span>
    ));
  }

  const parts = code.split(TOKEN_PATTERN);
  return parts.map((part, index) => {
    if (!part) return null;
    const tone = classifyToken(part, lang);
    return tone ? <span key={index} className={tone}>{part}</span> : <React.Fragment key={index}>{part}</React.Fragment>;
  });
}
