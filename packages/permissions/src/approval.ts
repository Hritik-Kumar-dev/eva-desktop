// Approval requests are single-use and bound to an exact action fingerprint.

import { createHash, randomUUID } from 'node:crypto';
import type { ApprovalCategory, ApprovalView } from '@eva/shared';

export interface ApprovalRequestInput {
  taskId: string;
  workspaceId: string;
  category: ApprovalCategory;
  tool: string;
  title: string;
  reason: string;
  preview: string;
  paths: string[];
  args: unknown;
  ttlMs?: number;
}

export interface PendingApproval {
  view: ApprovalView;
  /** Resolves true only when the user explicitly grants this exact action. */
  decision: Promise<boolean>;
}

export const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;

/** Deterministic JSON: object keys sorted, undefined dropped, arrays preserved. */
export function stableStringify(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === 'object') {
      const entries = Object.entries(input as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b));
      return Object.fromEntries(entries.map(([key, item]) => [key, walk(item)]));
    }
    return input;
  };
  return JSON.stringify(walk(value));
}

export function fingerprintAction(input: {
  tool: string;
  args: unknown;
  workspaceId: string;
  category: ApprovalCategory;
}): string {
  const payload = stableStringify({
    tool: input.tool,
    args: input.args ?? {},
    workspaceId: input.workspaceId,
    category: input.category,
  });
  return createHash('sha256').update(payload).digest('hex');
}

interface PendingRecord extends PendingApproval {
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  resolve: (granted: boolean) => void;
}

export class ApprovalStore {
  private readonly pending = new Map<string, PendingRecord>();

  request(input: ApprovalRequestInput): PendingApproval {
    const fingerprint = fingerprintAction({
      tool: input.tool,
      args: input.args,
      workspaceId: input.workspaceId,
      category: input.category,
    });

    const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS);
    const id = randomUUID();
    const view: ApprovalView = {
      id,
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      category: input.category,
      tool: input.tool,
      title: input.title,
      reason: input.reason,
      preview: input.preview,
      paths: input.paths,
      fingerprint,
      expiresAt: Date.now() + ttlMs,
    };

    let resolve!: (granted: boolean) => void;
    const decision = new Promise<boolean>((res) => {
      resolve = res;
    });

    const timer = setTimeout(() => {
      this.settle(id, false);
    }, ttlMs);
    // Do not hold the event loop open for a pending approval.
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();

    const record: PendingRecord = {
      view,
      decision,
      timer,
      settled: false,
      resolve,
    };
    this.pending.set(id, record);

    return { view, decision };
  }

  respond(approvalId: string, granted: boolean): ApprovalView | undefined {
    const record = this.pending.get(approvalId);
    if (!record) return undefined;
    this.settle(approvalId, granted);
    return record.view;
  }

  /** Deny every pending approval for a task (cancellation, crash, shutdown). */
  cancelTask(taskId: string): void {
    for (const [id, record] of this.pending) {
      if (record.view.taskId === taskId) this.settle(id, false);
    }
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, false);
  }

  list(): ApprovalView[] {
    return [...this.pending.values()].map((record) => record.view);
  }

  private settle(approvalId: string, granted: boolean): void {
    const record = this.pending.get(approvalId);
    if (!record || record.settled) return;
    record.settled = true;
    clearTimeout(record.timer);
    this.pending.delete(approvalId);
    record.resolve(granted);
  }
}
