#!/usr/bin/env bun
/**
 * Starts `tauri dev`, working around a WebKitGTK crash on recent GNOME.
 *
 * gnome-settings-daemon 50 moved the font-rendering keys out of
 * `org.gnome.settings-daemon.plugins.xsettings` into a `.deprecated` schema,
 * but WebKitGTK still reads `antialiasing` from the old path and aborts the
 * whole process with:
 *
 *   GLib-GIO-ERROR: Settings schema 'org.gnome.settings-daemon.plugins.xsettings'
 *   does not contain a key named 'antialiasing'
 *
 * GTK's X11 backend takes the same font settings from XSETTINGS instead, so on
 * an affected Wayland session we fall back to it (XWayland) for the dev app.
 */
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const XSETTINGS_SCHEMA = 'org.gnome.settings-daemon.plugins.xsettings';

/** WebKit reads this key at startup; GNOME 50 no longer defines it there. */
export function isMissingAntialiasingKey(keys: string): boolean {
  return !keys.split(/\s+/).filter(Boolean).includes('antialiasing');
}

function readXsettingsKeys(): string | undefined {
  try {
    return execFileSync('gsettings', ['list-keys', XSETTINGS_SCHEMA], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

function needsX11Backend(): boolean {
  if (process.platform !== 'linux') return false;
  if (process.env.GDK_BACKEND) return false;
  // Without an X server there is no X11 backend to fall back to.
  if (!process.env.DISPLAY) return false;
  const wayland =
    process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY);
  if (!wayland) return false;
  const keys = readXsettingsKeys();
  return keys !== undefined && isMissingAntialiasingKey(keys);
}

const env = { ...process.env };
if (needsX11Backend()) {
  env.GDK_BACKEND = 'x11';
  console.log(
    `${XSETTINGS_SCHEMA} has no 'antialiasing' key (gnome-settings-daemon 50+); ` +
      'using GDK_BACKEND=x11. Set GDK_BACKEND=wayland to override.',
  );
}

const child = spawn('bun', ['run', '--cwd', 'apps/desktop', 'tauri', 'dev'], {
  cwd: root,
  env,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  process.exit(signal ? 1 : (code ?? 1));
});
