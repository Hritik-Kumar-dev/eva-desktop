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
  return typeof command === 'string' ? command : '';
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
  return commandOf(call.args).length > 0 ? COMMAND_VERIFY_PATTERN.test(command) : false;
}

export function checkCompletion(summary: CompletionSummary): CompletionCheckResult {
  const successful = summary.toolCalls.filter((call) => call.ok);

  const mutations = successful.filter(isContentMutationCall);
  const verifications = successful.filter(isVerificationCall);

  if (mutations.length === 0) {
    return { required: false, verified: true, reason: 'No files were changed in this turn' };
  }

  if (verifications.length > 0) {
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
    reason: `Changed ${mutations.map((call) => call.name).join(', ')} without running a test, build or check`,
  };
}
