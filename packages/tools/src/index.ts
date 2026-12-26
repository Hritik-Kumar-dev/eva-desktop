export * from './types.js';
export * from './registry.js';
export * from './fs.js';
export * from './shell.js';
export * from './git.js';
export * from './github.js';

import { ToolRegistry } from './registry.js';
import { filesystemTools } from './fs.js';
import { shellTools } from './shell.js';
import { gitTools } from './git.js';
import { githubTools } from './github.js';
import type { ToolDefinition } from './types.js';

/** Full local coding toolset. */
export function codingTools(): ToolDefinition[] {
  return [...filesystemTools(), ...shellTools(), ...gitTools(), ...githubTools()] as ToolDefinition[];
}

export function createCodingRegistry(): ToolRegistry {
  return new ToolRegistry(codingTools());
}
export * from './computer.js';
