// The only bridge between the renderer and the Tauri shell.

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { ClientMethod, EvaEvent, ParamsOf } from '@eva/shared';

export interface RuntimeStatus {
  running: boolean;
  restarts: number;
  detail: string;
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function assertTauri(): void {
  if (!isTauri()) {
    throw new Error(
      'The Eva runtime is only available inside the desktop shell. Run `bun run desktop:tauri:dev` instead of opening the Vite URL in a browser.'
    );
  }
}

export async function rpc<M extends ClientMethod>(
  method: M,
  params: ParamsOf<M> | Record<string, unknown> = {}
): Promise<any> {
  assertTauri();
  return invoke('runtime_rpc', { request: { method, params } });
}

export async function runtimeStatus(): Promise<RuntimeStatus> {
  assertTauri();
  return invoke('runtime_status');
}

export async function onEvaEvent(handler: (event: EvaEvent) => void): Promise<UnlistenFn> {
  assertTauri();
  return listen<EvaEvent>('eva://event', (payload) => handler(payload.payload));
}

export async function onDeepLink(handler: (url: string) => void): Promise<UnlistenFn> {
  assertTauri();
  return listen<string>('eva://deep-link', (payload) => handler(payload.payload));
}

export async function pickDirectory(): Promise<string | null> {
  assertTauri();
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({ directory: true, multiple: false, title: 'Select a project directory' });
  return typeof selected === 'string' ? selected : null;
}

export async function openExternal(url: string): Promise<void> {
  assertTauri();
  const { openUrl } = await import('@tauri-apps/plugin-opener');
  await openUrl(url);
}

export async function configureVoiceShortcut(shortcut: string, enabled: boolean): Promise<{ registered: boolean; backend: string; shortcut: string }> {
  return invoke('configure_voice_shortcut', { shortcut, enabled });
}
