import type { ReasoningEffortValue, ServiceTierValue } from './types.js';

const KNOWN_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

// Codex defines effort as a model-advertised string, not a closed enum.
// Keep it a single Telegram-safe identifier, distinct from reset actions.
export function parseReasoningEffort(value: unknown): ReasoningEffortValue | null {
  if (typeof value !== 'string') return null;
  const effort = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,46}$/.test(effort) || effort === 'default' || effort === 'reset') return null;
  return effort;
}

export function normalizeRequestedEffort(value: string, advertised: readonly string[] = []): ReasoningEffortValue | null {
  const effort = parseReasoningEffort(value);
  return effort && (KNOWN_EFFORTS.includes(effort) || advertised.includes(effort)) ? effort : null;
}

export function parseServiceTier(value: unknown): ServiceTierValue | null {
  if (value === 'priority' || value === 'fast') return 'fast';
  if (value === 'flex') return 'flex';
  return null;
}
