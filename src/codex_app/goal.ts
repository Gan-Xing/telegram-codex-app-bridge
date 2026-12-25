import type { ThreadGoal, ThreadGoalStatus } from '../types.js';

// RPC responses and notifications use the same goal, sometimes with the
// thread id on the envelope rather than on the goal itself.
export function parseThreadGoal(params: unknown): ThreadGoal | null {
  const outer = asObject(params);
  const goal = asObject('goal' in outer ? outer.goal : outer.threadGoal ?? outer.data ?? outer);
  const threadId = goal.threadId ?? goal.thread_id ?? outer.threadId ?? outer.thread_id;
  if (typeof threadId !== 'string' || !threadId.trim() || !isGoalStatus(goal.status)) {
    return null;
  }
  return {
    threadId: threadId.trim(),
    objective: typeof goal.objective === 'string' ? goal.objective : '',
    status: goal.status,
    tokenBudget: optionalNumber(goal.tokenBudget ?? goal.token_budget),
    tokensUsed: optionalNumber(goal.tokensUsed ?? goal.tokens_used),
    timeUsedSeconds: optionalNumber(goal.timeUsedSeconds ?? goal.time_used_seconds),
    createdAt: timestamp(goal.createdAt ?? goal.created_at),
    updatedAt: timestamp(goal.updatedAt ?? goal.updated_at),
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function isGoalStatus(value: unknown): value is ThreadGoalStatus {
  return value === 'active' || value === 'paused' || value === 'blocked'
    || value === 'usageLimited' || value === 'budgetLimited' || value === 'complete';
}

function optionalNumber(value: unknown): number | null {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : null;
}

function timestamp(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value !== 'number') return null;
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
