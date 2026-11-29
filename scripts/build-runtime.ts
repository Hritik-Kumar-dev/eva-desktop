#!/usr/bin/env bun
/**
 * Compiles the local runtime into a single executable that Tauri bundles as a
 * resource (`apps/desktop/src-tauri/binaries/eva-runtime`).
 *
 * Users of a packaged release do not need Bun installed.
 */
import { $ } from 'bun';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const entry = path.join(root, 'packages/runtime/src/main.ts');
const outDir = path.join(root, 'apps/desktop/src-tauri/binaries');
const target = process.env.EVA_BUN_TARGET ?? defaultTarget();

function defaultTarget(): string {
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (!['linux', 'darwin', 'windows'].includes(platform)) {
    throw new Error(`Unsupported platform for the Eva runtime: ${process.platform}`);
  }
  return `bun-${platform}-${arch}`;
}

if (!existsSync(entry)) {
  throw new Error(`Runtime entry point missing: ${entry}`);
}

mkdirSync(outDir, { recursive: true });
// Windows executables need the .exe suffix for the OS to run them.
const extension = target.includes('windows') || process.platform === 'win32' ? '.exe' : '';
const outfile = path.join(outDir, `eva-runtime${extension}`);

console.log(`Compiling ${path.relative(root, entry)} -> ${path.relative(root, outfile)} (${target})`);
await $`bun build ${entry} --compile --target=${target} --outfile ${outfile}`;

console.log(`Runtime built: ${outfile}`);
