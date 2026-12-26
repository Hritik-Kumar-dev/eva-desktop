// The model/tool loop. Provider-agnostic, approval-gated, cancellable.
//
// One invariant matters most: a tool is only executed after the central policy
// and, for high-impact actions, an explicit approval. Tool results always flow
// back to the model, including denials and failures.

import {
  EvaError,
  type ApprovalCategory,
  type AutonomyPreset,
  type ModelRole,
} from '@eva/shared';
import { decide } from '@eva/permissions';
import type { LlmMessage, LlmToolCall, ProviderAdapter } from '@eva/providers';
import type { ToolContext, ToolDescription, ToolRegistry, ToolResult } from '@eva/tools';
import {
  checkCompletion,
  isContentMutationCall,
  type CompletionCheckResult,
  type VerifiableToolCall,
} from './verification.js';

export interface ApprovalRequestInput {
  tool: string;
  category: ApprovalCategory;
  destructive: boolean;
  description: ToolDescription;
  args: unknown;
}

export interface ApprovalGate {
  request(input: ApprovalRequestInput): Promise<{
    granted: boolean;
    approvalId?: string;
    reason?: string;
  }>;
}

export type AgentEvent =
  | { type: 'model'; providerId: string; model: string; role: ModelRole; reason: string }
  | { type: 'text'; text: string }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number }
  | {
      type: 'tool_start';
      callId: string;
      name: string;
      category: ApprovalCategory;
      args: unknown;
      description: ToolDescription;
    }
  | { type: 'tool_output'; callId: string; stream: 'stdout' | 'stderr'; chunk: string }
  | {
      type: 'tool_result';
      callId: string;
      name: string;
      ok: boolean;
      summary: string;
      durationMs: number;
      errorCode?: string;
      result?: ToolResult;
    }
  | { type: 'verification'; result: CompletionCheckResult; attempt: number };

export interface AgentRunOptions {
  provider: ProviderAdapter;
  providerId: string;
  model: string;
  role: ModelRole;
  routeReason: string;
  systemPrompt: string;
  tools: ToolRegistry;
  toolContext: ToolContext;
  history?: LlmMessage[];
  userMessage: string;
  autonomy: AutonomyPreset;
  gate: ApprovalGate;
  signal?: AbortSignal;
  maxIterations?: number;
  maxTokens?: number;
  temperature?: number;
  /** Disable the verification re-prompt (tests/debugging only). */
  verifyCompletion?: boolean;
  maxVerificationRetries?: number;
  onEvent?: (event: AgentEvent) => void;
  /** Durable provider-neutral checkpoint, including tool calls and results. */
  onCheckpoint?: (messages: LlmMessage[]) => void;
}

export interface AgentTurnResult {
  text: string;
  messages: LlmMessage[];
  toolCalls: VerifiableToolCall[];
  changedFiles: string[];
  verification: CompletionCheckResult;
  usage: { promptTokens: number; completionTokens: number };
  cancelled: boolean;
  iterations: number;
}

const MAX_TOOL_CONTENT_CHARS = 80_000;

function abortError(): Error {
  const error = new Error('Turn cancelled');
  error.name = 'AbortError';
  return error;
}

function isAborted(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted);
}

function callPaths(call: LlmToolCall): string[] {
  if (Array.isArray(call.args.edits)) {
    return (call.args.edits as Array<{ path?: unknown }>)
      .map((edit) => edit.path)
      .filter((value): value is string => typeof value === 'string');
  }
  const candidate = call.args.path ?? call.args.file ?? call.args.cwd;
  return typeof candidate === 'string' ? [candidate] : [];
}

function serialiseToolResult(result: ToolResult): string {
  const text = JSON.stringify(result);
  if (text.length <= MAX_TOOL_CONTENT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_CONTENT_CHARS)}\n…[tool output truncated]`;
}

interface ModelTurn {
  text: string;
  toolCalls: LlmToolCall[];
  reason: string;
  providerContent?: unknown[];
}

/** Provider blocks and screenshots live only for this turn, so they never leave it. */
function withoutTransient(message: LlmMessage): LlmMessage {
  if (message.role === 'tool' && message.images) {
    const { images: _images, ...rest } = message;
    return rest;
  }
  if (message.role !== 'assistant' || !message.providerContent) return message;
  const { providerContent: _dropped, ...rest } = message;
  return rest;
}

async function collectTurn(
  provider: ProviderAdapter,
  request: {
    model: string;
    messages: LlmMessage[];
    tools: ReturnType<ToolRegistry['toLlmTools']>;
    maxTokens?: number;
    temperature?: number;
    signal?: AbortSignal;
  },
  onEvent?: (event: AgentEvent) => void
): Promise<ModelTurn> {
  let providerContent: unknown[] | undefined;
  let text = '';
  const toolCalls: LlmToolCall[] = [];
  let reason = 'other';

  const stream = provider.stream(request);
  for await (const event of stream) {
    switch (event.type) {
      case 'text':
        text += event.text;
        onEvent?.({ type: 'text', text: event.text });
        break;
      case 'tool_call':
        toolCalls.push(event.call);
        break;
      case 'usage':
        onEvent?.({
          type: 'usage',
          promptTokens: event.promptTokens,
          completionTokens: event.completionTokens,
        });
        break;
      case 'provider_content':
        providerContent = event.content;
        break;
      case 'done':
        reason = event.reason;
        break;
      default:
        break;
    }
  }

  return { text, toolCalls, reason, ...(providerContent ? { providerContent } : {}) };
}

export async function runAgentTurn(options: AgentRunOptions): Promise<AgentTurnResult> {
  const {
    provider,
    providerId,
    model,
    role,
    routeReason,
    tools,
    toolContext,
    autonomy,
    gate,
    signal,
    onEvent,
  } = options;

  const messages: LlmMessage[] = [
    { role: 'system', content: options.systemPrompt },
    ...(options.history ?? []),
    { role: 'user', content: options.userMessage },
  ];

  const transcript = () => messages.map(withoutTransient);
  const checkpoint = () => options.onCheckpoint?.(transcript().slice(1));
  checkpoint();
  const toolSpecs = tools.toLlmTools();
  const toolHistory: VerifiableToolCall[] = [];
  const changedFiles = new Set<string>();
  const usage = { promptTokens: 0, completionTokens: 0 };
  const maxIterations = options.maxIterations ?? 20;
  const maxVerificationRetries = options.maxVerificationRetries ?? 2;
  const verify = options.verifyCompletion ?? true;

  let verification: CompletionCheckResult = {
    required: false,
    verified: true,
    reason: 'No completion check ran',
  };
  let verificationAttempts = 0;
  let iterations = 0;

  onEvent?.({
    type: 'model',
    providerId,
    model,
    role,
    reason: routeReason,
  });

  for (; iterations < maxIterations; iterations++) {
    if (isAborted(signal)) {
      return { text: '', messages: transcript(), toolCalls: toolHistory, changedFiles: [...changedFiles], verification, usage, cancelled: true, iterations };
    }

    let turn: ModelTurn;
    try {
      turn = await collectTurn(
        provider,
        {
          model,
          messages,
          tools: toolSpecs,
          maxTokens: options.maxTokens,
          temperature: options.temperature,
          signal,
        },
        (event) => {
          if (event.type === 'usage') {
            usage.promptTokens += event.promptTokens ?? 0;
            usage.completionTokens += event.completionTokens ?? 0;
          }
          onEvent?.(event);
        }
      );
    } catch (error) {
      if (isAborted(signal)) {
        return { text: '', messages: transcript(), toolCalls: toolHistory, changedFiles: [...changedFiles], verification, usage, cancelled: true, iterations };
      }
      throw EvaError.from(error);
    }

    if (isAborted(signal)) {
      return { text: turn.text, messages: transcript(), toolCalls: toolHistory, changedFiles: [...changedFiles], verification, usage, cancelled: true, iterations };
    }

    if (turn.reason === 'refusal') {
      throw new EvaError('provider_unavailable', 'The model declined this request.', {
        hint: 'Rephrase the request or switch to another model.',
      });
    }
    if (turn.reason === 'length') {
      throw new EvaError('provider_unavailable', 'The model response reached its output limit. Try a smaller task or increase the output limit.');
    }
    if (!turn.text.trim() && turn.toolCalls.length === 0) {
      throw new EvaError('provider_unavailable', 'The model returned an empty response. Check the provider and try again.');
    }

    if (turn.toolCalls.length === 0) {
      messages.push({
        role: 'assistant',
        content: turn.text,
        ...(turn.providerContent ? { providerContent: turn.providerContent } : {}),
      });
      checkpoint();

      if (verify && turn.text) {
        const check = checkCompletion({ answer: turn.text, toolCalls: toolHistory });
        if (check.required && !check.verified && verificationAttempts < maxVerificationRetries) {
          verificationAttempts++;
          onEvent?.({ type: 'verification', result: check, attempt: verificationAttempts });
          messages.push({
            role: 'system',
            content: `Completion check failed: ${check.reason}\n\nDo not claim the task is complete. Run the verification that fits this change (the project's test, build, typecheck or lint command), read the output, and fix failures. If verification is genuinely impossible, state exactly what could not be verified and why.`,
          });
          continue;
        }
        verification = check;
      } else {
        verification = { required: false, verified: true, reason: 'Verification disabled for this turn' };
      }

      return {
        text: turn.text,
        messages: transcript(),
        toolCalls: toolHistory,
        changedFiles: [...changedFiles],
        verification,
        usage,
        cancelled: false,
        iterations,
      };
    }

    messages.push({
      role: 'assistant',
      content: turn.text,
      toolCalls: turn.toolCalls,
      ...(turn.providerContent ? { providerContent: turn.providerContent } : {}),
    });

    checkpoint();
    for (const call of turn.toolCalls) {
      if (isAborted(signal)) {
        return { text: turn.text, messages: transcript(), toolCalls: toolHistory, changedFiles: [...changedFiles], verification, usage, cancelled: true, iterations };
      }

      const definition = tools.get(call.name);
      if (!definition) {
        const result: ToolResult = {
          ok: false,
          summary: `Unknown tool: ${call.name}`,
          error: { code: 'tool_failed', message: `Unknown tool: ${call.name}` },
        };
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: serialiseToolResult(result),
        });
        checkpoint();
        toolHistory.push({ name: call.name, args: call.args, ok: false });
        onEvent?.({
          type: 'tool_result',
          callId: call.id,
          name: call.name,
          ok: false,
          summary: result.summary,
          durationMs: 0,
          errorCode: 'tool_failed',
          result,
        });
        continue;
      }

      const parsed = definition.schema.safeParse(call.args);
      const parsedArgs = (parsed.success ? parsed.data : call.args) as Record<string, unknown>;
      const description = (() => {
        try {
          const base = definition.assess?.(parsedArgs as never, toolContext);
          return {
            title: base?.title ?? definition.name,
            preview: base?.preview ?? definition.name,
            paths: base?.paths ?? [],
            reason: base?.reason ?? definition.description,
            category: base?.category ?? definition.category,
            destructive: base?.destructive ?? false,
          };
        } catch {
          return {
            title: definition.name,
            preview: definition.name,
            paths: [],
            reason: definition.description,
            category: definition.category,
            destructive: false,
          };
        }
      })();

      onEvent?.({
        type: 'tool_start',
        callId: call.id,
        name: call.name,
        category: description.category,
        args: call.args,
        description: {
          title: description.title,
          preview: description.preview,
          paths: description.paths,
          reason: description.reason,
        },
      });

      const decision = decide(description.category, autonomy, {
        destructive: description.destructive,
      });

      let denialReason: string | undefined;

      if (decision === 'deny') {
        denialReason = `The "${autonomy}" autonomy preset does not allow this action`;
      } else if (decision === 'ask') {
        const approval = await gate.request({
          tool: call.name,
          category: description.category,
          destructive: description.destructive,
          description,
          args: call.args,
        });
        if (!approval.granted) {
          denialReason = approval.reason ?? 'The user did not approve this action';
        }
      }

      const startedAt = Date.now();

      if (denialReason) {
        const result: ToolResult = {
          ok: false,
          summary: `Permission denied: ${denialReason}`,
          error: { code: 'approval_denied', message: denialReason },
        };
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: serialiseToolResult(result),
        });
        checkpoint();
        toolHistory.push({ name: call.name, args: call.args, ok: false, denied: true });
        onEvent?.({
          type: 'tool_result',
          callId: call.id,
          name: call.name,
          ok: false,
          summary: result.summary,
          durationMs: Date.now() - startedAt,
          errorCode: 'approval_denied',
          result,
        });
        continue;
      }

      const { images, ...result }: ToolResult = await tools.execute(call.name, call.args, {
        ...toolContext,
        signal,
        onOutput: (stream, chunk) => onEvent?.({ type: 'tool_output', callId: call.id, stream, chunk }),
      });

      messages.push({
        role: 'tool',
        toolCallId: call.id,
        name: call.name,
        content: serialiseToolResult(result),
        ...(images?.length ? { images } : {}),
      });
      checkpoint();
      toolHistory.push({ name: call.name, args: call.args, ok: result.ok });

      if (result.ok && isContentMutationCall({ name: call.name, args: call.args })) {
        for (const changed of callPaths(call)) changedFiles.add(changed);
      }

      onEvent?.({
        type: 'tool_result',
        callId: call.id,
        name: call.name,
        ok: result.ok,
        summary: result.summary,
        durationMs: Date.now() - startedAt,
        ...(result.error ? { errorCode: result.error.code } : {}),
        result,
      });
    }
  }

  throw new EvaError(
    'tool_failed',
    `Agent exceeded ${maxIterations} iterations without a final answer`,
    { hint: 'Narrow the request or split it into smaller tasks.' }
  );
}
