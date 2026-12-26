import React from 'react';

export type IconName =
  | 'agent'
  | 'plus'
  | 'search'
  | 'folder'
  | 'folder-open'
  | 'files'
  | 'git-branch'
  | 'threads'
  | 'git-pull-request'
  | 'git-commit'
  | 'history'
  | 'settings'
  | 'chevron-left'
  | 'chevron-right'
  | 'chevron-down'
  | 'command'
  | 'close'
  | 'check'
  | 'alert'
  | 'clock'
  | 'terminal'
  | 'file-text'
  | 'edit'
  | 'refresh'
  | 'external'
  | 'send'
  | 'stop'
  | 'panel'
  | 'copy'
  | 'github'
  | 'code'
  | 'diff'
  | 'terminal-output'
  | 'shield'
  | 'plug'
  | 'spark'
  | 'trash'
  | 'mic'
  | 'volume'
  | 'volume-off'
  | 'monitor';

const PATHS: Record<IconName, React.ReactNode> = {
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6" /></>,
  volume: <><path d="M4 9.5v5h3.5L12 19V5L7.5 9.5H4Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12" /></>,
  'volume-off': <><path d="M4 9.5v5h3.5L12 19V5L7.5 9.5H4Z" /><path d="m16 9.5 5 5M21 9.5l-5 5" /></>,
  monitor: <><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M9 20h6M12 16v4" /></>,
  agent: (
    <>
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4A2.5 2.5 0 0 1 3 13.5v-8Z" />
      <path d="M8 8h8M8 11h5" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="m16 16 4.2 4.2" />
    </>
  ),
  folder: (
    <path d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 18H5a1.5 1.5 0 0 1-1.5-1.5v-10Z" />
  ),
  'folder-open': (
    <>
      <path d="M3.5 8V6.5A1.5 1.5 0 0 1 5 5h4l2 2h7.5A1.5 1.5 0 0 1 20 8.5V10" />
      <path d="M4 10h16l-2 8H6l-2-8Z" />
    </>
  ),
  files: (
    <>
      <path d="M6 3h7l4 4v9a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 16V4.5A1.5 1.5 0 0 1 6 3Z" />
      <path d="M13 3v4.5h4.5M8 12h6M8 15h4" />
    </>
  ),
  'git-branch': (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="18" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <path d="M6 7v10M18 7v2a5 5 0 0 1-5 5h-3" />
    </>
  ),
  threads: (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="18" cy="5" r="2" />
      <circle cx="12" cy="19" r="2" />
      <path d="M6 7v2a4 4 0 0 0 4 4h4a4 4 0 0 1 4 4M18 7v2a4 4 0 0 1-4 4h-2" />
    </>
  ),
  'git-pull-request': (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="17" r="2" />
      <path d="M6 7v10M18 15v-2a4 4 0 0 0-4-4H9" />
      <path d="m11.5 6.5-2 2 2 2" />
    </>
  ),
  'git-commit': (
    <>
      <circle cx="12" cy="12" r="3.5" />
      <path d="M3 12h5.5M15.5 12H21" />
    </>
  ),
  history: (
    <>
      <path d="M4.5 8.5A8 8 0 1 1 4 13" />
      <path d="M4.5 4.5v4h4M12 7.5V12l3 2" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.2 13.5a7.8 7.8 0 0 0 0-3l2-1.2-2-3.4-2.1 1a8 8 0 0 0-2.6-1.5L14.2 3h-4.4l-.3 2.4a8 8 0 0 0-2.6 1.5l-2.1-1-2 3.4 2 1.2a7.8 7.8 0 0 0 0 3l-2 1.2 2 3.4 2.1-1a8 8 0 0 0 2.6 1.5l.3 2.4h4.4l.3-2.4a8 8 0 0 0 2.6-1.5l2.1 1 2-3.4-2-1.2Z" />
    </>
  ),
  'chevron-left': <path d="m14.5 5-7 7 7 7" />,
  'chevron-right': <path d="m9.5 5 7 7-7 7" />,
  'chevron-down': <path d="m5 9.5 7 7 7-7" />,
  command: (
    <>
      <path d="M9 6a3 3 0 1 0-3 3h3V6ZM15 6a3 3 0 1 1 3 3h-3V6ZM9 18a3 3 0 1 1-3-3h3v3ZM15 18a3 3 0 1 0 3-3h-3v3ZM9 9h6v6H9z" />
    </>
  ),
  close: <path d="m6 6 12 12M18 6 6 18" />,
  trash: (
    <path d="M4 7h16M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7M6.5 7l.8 11.5a1.5 1.5 0 0 0 1.5 1.5h6.4a1.5 1.5 0 0 0 1.5-1.5L17.5 7M10 11v4.5M14 11v4.5" />
  ),
  check: <path d="m5 12.5 4.2 4.2L19 7" />,
  alert: (
    <>
      <path d="M12 3 2.8 19.5h18.4L12 3Z" />
      <path d="M12 9v4.5M12 17h.01" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="m7 9 3 3-3 3M12.5 15h4" />
    </>
  ),
  'terminal-output': (
    <>
      <path d="M4 6.5h16M4 10.5h10M4 14.5h13M4 18.5h7" />
    </>
  ),
  'file-text': (
    <>
      <path d="M6 3h7l4 4v9a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 16V4.5A1.5 1.5 0 0 1 6 3Z" />
      <path d="M13 3v4.5h4.5M8 12h6M8 15h4" />
    </>
  ),
  edit: (
    <>
      <path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3Z" />
      <path d="m14.5 7.5 3 3" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 11a8 8 0 0 0-14.3-4.6L4 8" />
      <path d="M4 4v4h4M4 13a8 8 0 0 0 14.3 4.6L20 16" />
      <path d="M20 20v-4h-4" />
    </>
  ),
  external: (
    <>
      <path d="M14 4h6v6M20 4l-8 8" />
      <path d="M18 13v5.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H11" />
    </>
  ),
  send: <path d="M4 11.5 20 4l-4.2 16-4.1-6.3L4 11.5ZM11.7 13.7 20 4" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="1" />,
  panel: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M9 4.5v15M12.5 9h4M12.5 12h4" />
    </>
  ),
  copy: (
    <>
      <rect x="8" y="8" width="11" height="12" rx="1.5" />
      <path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v10A1.5 1.5 0 0 0 5.5 17H8" />
    </>
  ),
  github: (
    <path d="M12 3.5a8.5 8.5 0 0 0-2.7 16.6c.4.1.6-.2.6-.5v-1.8c-2.4.5-2.9-1-2.9-1-.4-1-.9-1.2-.9-1.2-.8-.5.1-.5.1-.5.9.1 1.3.9 1.3.9.8 1.3 2 .9 2.5.7.1-.6.3-1 .6-1.2-1.9-.2-3.9-1-3.9-4.2 0-.9.3-1.6.9-2.2-.1-.2-.4-1.1.1-2.2 0 0 .7-.2 2.3.8a7.8 7.8 0 0 1 4.1 0c1.6-1 2.3-.8 2.3-.8.5 1.1.2 2 .1 2.2.6.6.9 1.3.9 2.2 0 3.2-2 4-3.9 4.2.3.3.6.8.6 1.6v2.3c0 .3.2.6.6.5A8.5 8.5 0 0 0 12 3.5Z" />
  ),
  code: (
    <>
      <path d="m8.5 7-5 5 5 5M15.5 7l5 5-5 5" />
    </>
  ),
  diff: (
    <>
      <path d="M7 4v16M5 6h4M5 18h4M17 4v16M15 9h4M15 15h4" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 4.5 6v5.5c0 4.3 3 7.8 7.5 9.5 4.5-1.7 7.5-5.2 7.5-9.5V6L12 3Z" />
      <path d="m8.5 12 2.2 2.2 4.8-5" />
    </>
  ),
  plug: (
    <>
      <path d="M9 3v6M15 3v6M6.5 9h11v2.5a5.5 5.5 0 0 1-11 0V9ZM12 17v4" />
    </>
  ),
  spark: (
    <>
      <path d="m12 3 1.5 6.5L20 11l-6.5 1.5L12 19l-1.5-6.5L4 11l6.5-1.5L12 3Z" />
    </>
  ),
};

export function Icon({
  name,
  size = 16,
  className,
}: {
  name: IconName;
  size?: number;
  className?: string;
}): JSX.Element {
  return (
    <svg
      className={`icon ${className ?? ''}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}

export function BrandMark({ size = 'normal' }: { size?: 'small' | 'normal' | 'large' }): JSX.Element {
  return (
    <span className={`brand-mark brand-mark-${size}`} aria-hidden="true">
      <svg viewBox="0 0 28 28" fill="none">
        <path d="M8 6.5h12M8 14h9M8 21.5h12" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
        <path d="M6.5 5v18" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" opacity=".5" />
      </svg>
    </span>
  );
}
