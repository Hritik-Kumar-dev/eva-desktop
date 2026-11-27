// Verification-first completion checks.
//
// Adapted from eva-agent/packages/core/src/verification.ts. The principle is
// unchanged: a turn that changed source files must show evidence (a test, build,
// typecheck or lint run) before a completion claim is accepted.

export interface VerifiableToolCall {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  denied?: boolean;
}

export interface CompletionSummary {
  answer: string;
  toolCalls: VerifiableToolCall[];
}

export interface CompletionCheckResult {
  required: boolean;
  verified: boolean;
  reason: string;
}

export const CONTENT_MUTATING_TOOLS = [
  'write_file',
  'write_absolute_file',
  'apply_patch',
  'delete_file',
  'rename_file',
] as const;

const CONTENT_MUTATION_SET = new Set<string>(CONTENT_MUTATING_TOOLS);

const COMMAND_WRITE_PATTERN =
  /(?:^|[;&|]\s*)(?:rm|mv|cp|touch|mkdir|rmdir|truncate|tee|sed\s+-i|perl\s+-i)\b|(?:^|[^>])>{1,2}\s*[^\s&|]/i;

const COMMAND_VERIFY_PATTERN =
  /(?:^|[;&|]\s*)(?:bun|npm|pnpm|yarn|npx|deno|node|pytest|python3?|cargo|go|mvn|gradle|gradlew|make|dotnet|ruby|rspec|php|composer)\s+(?:run\s+)?(?:test|tests|build|lint|typecheck|type-check|check-types|tsc|vitest|jest|mocha|ava)\b/i;

const COMPLETION_CLAIM_PATTERN =
  /\b(?:done|completed?|finished|fixed|implemented|resolved|ready to (?:ship|merge|review)|all (?:tests|checks) (?:pass|passed)|tests? pass(?:ed)?|build (?:passes|passed|succeeded)|successfully (?:implemented|fixed|added|updated|created|removed))\b/i;

const NEGATED_CLAIM_PATTERN =
  /\b(?:not|couldn't|could not|unable to|failed to|didn't|did not)\s+(?:yet\s+)?(?:be\s+)?(?:done|complete|fix|implement|finish|resolve|verify|confirm)\b/i;

function commandOf(args: Record<string, unknown>): string {
  const command = args.command ?? args.cmd ?? args.script;
  if (typeof command !== 'string') return '';
  if (args.shell === true) return command;
  const argv = Array.isArray(args.args) ? args.args.filter((arg): arg is string => typeof arg === 'string') : [];
  return [command.replace(/^.*[\\/]/, ''), ...argv].join(' ');
}

export function isContentMutationCall(call: Pick<VerifiableToolCall, 'name' | 'args'>): boolean {
  if (CONTENT_MUTATION_SET.has(call.name)) return true;
  if (call.name !== 'run_command') return false;
  const command = commandOf(call.args);
  if (!command) return false;
  if (COMMAND_VERIFY_PATTERN.test(command)) return false;
  return COMMAND_WRITE_PATTERN.test(command);
}

export function isVerificationCall(call: Pick<VerifiableToolCall, 'name' | 'args'>): boolean {
  if (call.name === 'run_tests' || call.name === 'run_build') return true;
  if (call.name !== 'run_command') return false;
  const command = commandOf(call.args);
  return COMMAND_VERIFY_PATTERN.test(command) || /^(?:pytest|rspec|tsc|vitest|jest)(?:\s|$)|^python3?\s+-m\s+pytest(?:\s|$)|^cargo\s+check(?:\s|$)/i.test(command);
}

export function checkCompletion(summary: CompletionSummary): CompletionCheckResult {
  const successful = summary.toolCalls.filter((call) => call.ok);

  const mutations = successful.filter(isContentMutationCall);
  const lastMutation = summary.toolCalls.findLastIndex((call) => call.ok && isContentMutationCall(call));
  // Evidence must cover the final edit. A failed re-run invalidates an earlier pass.
  const checks = summary.toolCalls.slice(lastMutation + 1).filter((call) => !call.denied && isVerificationCall(call));
  const verifications = checks.filter((call) => call.ok);

  if (mutations.length === 0) {
    return { required: false, verified: true, reason: 'No files were changed in this turn' };
  }

  if (verifications.length > 0 && checks.every((call) => call.ok)) {
    return {
      required: true,
      verified: true,
      reason: `Verified with ${verifications.map((call) => call.name).join(', ')}`,
    };
  }

  const claimsCompletion =
    COMPLETION_CLAIM_PATTERN.test(summary.answer) && !NEGATED_CLAIM_PATTERN.test(summary.answer);

  return {
    required: claimsCompletion || mutations.length > 0,
    verified: false,
    reason: checks.some((call) => !call.ok) ? 'A verification command failed after the final edit' : 'No successful test, build or check ran after the final edit',
  };
}
