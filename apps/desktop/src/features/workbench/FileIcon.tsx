import React from 'react';

const COLORS: Record<string, string> = {
  ts: '#519aba',
  tsx: '#519aba',
  js: '#d8c04a',
  jsx: '#d8c04a',
  mjs: '#d8c04a',
  cjs: '#d8c04a',
  json: '#cbcb41',
  css: '#9b8fd6',
  scss: '#d47fa6',
  html: '#e37933',
  md: '#8fa6b8',
  mdx: '#8fa6b8',
  py: '#5aa9d6',
  rs: '#d08770',
  go: '#6fc7d8',
  java: '#d47f4a',
  c: '#8a9bb0',
  cpp: '#8a9bb0',
  h: '#8a9bb0',
  sh: '#8fbc8f',
  yml: '#a8b6c4',
  yaml: '#a8b6c4',
  toml: '#a8b6c4',
  png: '#b48ead',
  jpg: '#b48ead',
  jpeg: '#b48ead',
  gif: '#b48ead',
  svg: '#d9a05b',
  ico: '#d9a05b',
  lock: '#7d8590',
  env: '#c9a227',
  sql: '#e0a458',
};

function extension(name: string): string {
  if (name.startsWith('.env')) return 'env';
  const index = name.lastIndexOf('.');
  return index === -1 ? '' : name.slice(index + 1).toLowerCase();
}

export function FileIcon({
  name,
  type,
  open = false,
}: {
  name: string;
  type: 'file' | 'dir' | 'symlink';
  open?: boolean;
}): JSX.Element {
  if (type === 'dir') {
    return (
      <svg className="file-icon folder" viewBox="0 0 16 16" aria-hidden="true">
        <path
          d="M1.5 3.75c0-.55.45-1 1-1h3.2c.3 0 .58.13.77.36l.9 1.09h6.13c.55 0 1 .45 1 1v7.05c0 .55-.45 1-1 1H2.5c-.55 0-1-.45-1-1V3.75Z"
          fill={open ? '#5b4a1f' : '#3d3418'}
          stroke="#b39a4e"
          strokeWidth="1"
        />
        {open ? <path d="M2.2 6.5h11.4l-1.1 5.4H3.1L2.2 6.5Z" fill="#6b5721" /> : null}
      </svg>
    );
  }

  const color = type === 'symlink' ? '#8fa6b8' : COLORS[extension(name)] ?? '#8b949e';
  return (
    <svg className="file-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M4 1.75h5.1L13 5.65v8.6c0 .55-.45 1-1 1H4c-.55 0-1-.45-1-1V2.75c0-.55.45-1 1-1Z"
        fill="#15181d"
        stroke="#3a4048"
        strokeWidth="1"
      />
      <path d="M9 2v3.8h3.8" fill="none" stroke="#3a4048" strokeWidth="1" />
      <path d="M5.4 8.4h5.2M5.4 10.4h4.2M5.4 12.4h3" stroke={color} strokeWidth="1.15" strokeLinecap="round" opacity="0.9" />
    </svg>
  );
}
