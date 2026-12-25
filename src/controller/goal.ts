import { resolveEngineCapabilities, type EngineProvider } from '../engine/types.js';
import { t } from '../i18n.js';
import type { Logger } from '../logger.js';
import type { BridgeStore } from '../store/database.js';
import type { TelegramCallbackEvent, TelegramTextEvent } from '../telegram/gateway.js';
import type { AppLocale, ThreadBinding, ThreadGoal, ThreadGoalStatus } from '../types.js';
import { buildGoalKeyboard, formatGoalMessage } from './presentation.js';
import type { TelegramMessageService } from './telegram_message_service.js';
import type { ThreadSessionService } from './thread_session.js';
import { formatUserError } from './utils.js';

const MAX_GOAL_OBJECTIVE_LENGTH = 4000;

type GoalAction = 'pause' | 'resume' | 'clear' | 'refresh';

interface GoalCoordinatorHost {
  store: BridgeStore;
  logger: Logger;
  app: Pick<EngineProvider, 'capabilities' | 'getGoal' | 'setGoal' | 'clearGoal'>;
  sessions: Pick<ThreadSessionService, 'createBinding' | 'ensureThreadReady'>;
  messages: Pick<TelegramMessageService, 'sendMessage' | 'sendHtmlMessage' | 'editHtmlMessage'>;
  localeForChat: (scopeId: string) => AppLocale;
  answerCallback: (callbackQueryId: string, text: string) => Promise<void>;
}

export class GoalCoordinator {
  constructor(private readonly host: GoalCoordinatorHost) {}

  async handleCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    if (!this.supportsGoals()) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'goal_unsupported'));
      return;
    }
    const raw = args.join(' ').trim();
    if (!raw) {
      await this.showCurrentGoal(event.scopeId, locale);
      return;
    }
    const normalized = raw.toLowerCase();
    if (normalized === 'pause') {
      await this.updateCurrentGoalStatus(event.scopeId, locale, 'paused', 'goal_paused');
      return;
    }
    if (normalized === 'resume') {
      await this.updateCurrentGoalStatus(event.scopeId, locale, 'active', 'goal_resumed');
      return;
    }
    if (normalized === 'clear') {
      await this.clearCurrentGoal(event.scopeId, locale, null);
      return;
    }
    const editing = normalized === 'edit' || normalized.startsWith('edit ');
    const objective = editing ? raw.slice(4).trim() : raw;
    await this.setGoalObjective(event.scopeId, locale, objective, editing ? 'goal_updated' : 'goal_set');
  }

  async handleCallback(event: TelegramCallbackEvent, providerProfileId: string, threadId: string, action: GoalAction, locale: AppLocale): Promise<void> {
    if (!this.supportsGoals()) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_unsupported'));
      return;
    }
    const activeProfileId = this.host.store.getActiveProviderProfile(event.scopeId);
    if (activeProfileId !== providerProfileId) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_profile_mismatch'));
      return;
    }
    const card = this.host.store.getGoalCard(event.scopeId, providerProfileId, threadId);
    if (card && card.messageId !== null && card.messageId !== event.messageId) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_card_mismatch'));
      return;
    }
    try {
      if (action === 'clear') {
        await this.clearGoal(event.scopeId, providerProfileId, threadId, locale, event.messageId);
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_cleared'));
        return;
      }
      if (action === 'refresh') {
        const goal = await this.requireGetGoal(event.scopeId, threadId);
        if (!goal) {
          await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_no_active_goal'));
          await this.editOrForget(event.scopeId, event.messageId, t(locale, 'goal_no_active_goal'), []);
          this.host.store.removeGoalCard(event.scopeId, providerProfileId, threadId);
          return;
        }
        await this.renderGoal(event.scopeId, providerProfileId, goal, event.messageId);
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_updated'));
        return;
      }
      const goal = await this.requireSetGoal(event.scopeId, {
        threadId,
        status: action === 'pause' ? 'paused' : 'active',
      });
      await this.renderGoal(event.scopeId, providerProfileId, goal, event.messageId);
      await this.host.answerCallback(event.callbackQueryId, t(locale, action === 'pause' ? 'goal_paused' : 'goal_resumed'));
    } catch (error) {
      await this.handleUserFacingError(event.scopeId, locale, error);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_action_unavailable'));
    }
  }

  async handleGoalUpdated(params: unknown): Promise<void> {
    const goal = normalizeGoalFromParams(params);
    if (!goal) {
      return;
    }
    const providerProfileId = readProfileId(params);
    const scopeId = this.host.store.findChatIdByThreadId(goal.threadId);
    if (!scopeId) {
      return;
    }
    const effectiveProfileId = providerProfileId ?? this.host.store.getActiveProviderProfile(scopeId);
    const existing = this.host.store.getGoalCard(scopeId, effectiveProfileId, goal.threadId);
    if (!existing?.messageId) {
      this.saveGoalCard(scopeId, effectiveProfileId, goal, null);
      return;
    }
    await this.renderGoal(scopeId, effectiveProfileId, goal, existing.messageId);
  }

  async handleGoalCleared(params: unknown): Promise<void> {
    const threadId = readThreadId(params);
    if (!threadId) {
      return;
    }
    const providerProfileId = readProfileId(params);
    const card = this.host.store.findGoalCardByThreadId(threadId, providerProfileId);
    const scopeId = card?.scopeId ?? this.host.store.findChatIdByThreadId(threadId);
    if (!scopeId) {
      return;
    }
    const effectiveProfileId = providerProfileId ?? card?.providerProfileId ?? this.host.store.getActiveProviderProfile(scopeId);
    if (card?.messageId) {
      const locale = this.host.localeForChat(scopeId);
      await this.editOrForget(scopeId, card.messageId, t(locale, 'goal_cleared'), []);
    }
    this.host.store.removeGoalCard(scopeId, effectiveProfileId, threadId);
  }

  private async showCurrentGoal(scopeId: string, locale: AppLocale): Promise<void> {
    const binding = await this.resolveBinding(scopeId, false, locale);
    if (!binding) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'goal_no_thread_bound'));
      return;
    }
    try {
      const goal = await this.requireGetGoal(scopeId, binding.threadId);
      if (!goal) {
        await this.host.messages.sendMessage(scopeId, t(locale, 'goal_no_active_goal'));
        return;
      }
      await this.renderGoal(scopeId, this.host.store.getActiveProviderProfile(scopeId), goal, null);
    } catch (error) {
      await this.handleUserFacingError(scopeId, locale, error);
    }
  }

  private async setGoalObjective(scopeId: string, locale: AppLocale, objective: string, successKey: 'goal_set' | 'goal_updated'): Promise<void> {
    const validation = validateObjective(objective);
    if (validation) {
      await this.host.messages.sendMessage(scopeId, t(locale, validation));
      return;
    }
    const binding = await this.resolveBinding(scopeId, true, locale);
    if (!binding) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'goal_no_thread_bound'));
      return;
    }
    try {
      const goal = await this.requireSetGoal(scopeId, {
        threadId: binding.threadId,
        objective,
        status: 'active',
      });
      await this.renderGoal(scopeId, this.host.store.getActiveProviderProfile(scopeId), goal, null);
      await this.host.messages.sendMessage(scopeId, t(locale, successKey));
    } catch (error) {
      await this.handleUserFacingError(scopeId, locale, error);
    }
  }

  private async updateCurrentGoalStatus(
    scopeId: string,
    locale: AppLocale,
    status: ThreadGoalStatus,
    successKey: 'goal_paused' | 'goal_resumed',
  ): Promise<void> {
    const binding = await this.resolveBinding(scopeId, false, locale);
    if (!binding) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'goal_no_thread_bound'));
      return;
    }
    try {
      const goal = await this.requireSetGoal(scopeId, { threadId: binding.threadId, status });
      await this.renderGoal(scopeId, this.host.store.getActiveProviderProfile(scopeId), goal, null);
      await this.host.messages.sendMessage(scopeId, t(locale, successKey));
    } catch (error) {
      await this.handleUserFacingError(scopeId, locale, error);
    }
  }

  private async clearCurrentGoal(scopeId: string, locale: AppLocale, messageId: number | null): Promise<void> {
    const binding = await this.resolveBinding(scopeId, false, locale);
    if (!binding) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'goal_no_thread_bound'));
      return;
    }
    try {
      await this.clearGoal(scopeId, this.host.store.getActiveProviderProfile(scopeId), binding.threadId, locale, messageId);
      await this.host.messages.sendMessage(scopeId, t(locale, 'goal_cleared'));
    } catch (error) {
      await this.handleUserFacingError(scopeId, locale, error);
    }
  }

  private async clearGoal(
    scopeId: string,
    providerProfileId: string,
    threadId: string,
    locale: AppLocale,
    messageId: number | null,
  ): Promise<void> {
    await this.requireClearGoal(scopeId, threadId);
    const cached = this.host.store.getGoalCard(scopeId, providerProfileId, threadId);
    const targetMessageId = messageId ?? cached?.messageId ?? null;
    if (targetMessageId !== null) {
      await this.editOrForget(scopeId, targetMessageId, t(locale, 'goal_cleared'), []);
    }
    this.host.store.removeGoalCard(scopeId, providerProfileId, threadId);
  }

  private async resolveBinding(scopeId: string, createIfMissing: boolean, locale: AppLocale): Promise<ThreadBinding | null> {
    const existing = this.host.store.getBinding(scopeId);
    if (!existing) {
      return createIfMissing ? this.host.sessions.createBinding(scopeId, null) : null;
    }
    try {
      return await this.host.sessions.ensureThreadReady(scopeId, existing);
    } catch (error) {
      await this.handleUserFacingError(scopeId, locale, error);
      return null;
    }
  }

  private async renderGoal(scopeId: string, providerProfileId: string, goal: ThreadGoal, messageId: number | null): Promise<number> {
    const locale = this.host.localeForChat(scopeId);
    const html = formatGoalMessage(locale, goal);
    const keyboard = buildGoalKeyboard(locale, goal, providerProfileId);
    const existing = this.host.store.getGoalCard(scopeId, providerProfileId, goal.threadId);
    const targetMessageId = messageId ?? existing?.messageId ?? null;
    if (targetMessageId !== null) {
      const edited = await this.editOrForget(scopeId, targetMessageId, html, keyboard);
      if (edited) {
        this.saveGoalCard(scopeId, providerProfileId, goal, targetMessageId);
        return targetMessageId;
      }
    }
    const sentMessageId = await this.host.messages.sendHtmlMessage(scopeId, html, keyboard);
    this.saveGoalCard(scopeId, providerProfileId, goal, sentMessageId);
    return sentMessageId;
  }

  private async editOrForget(scopeId: string, messageId: number, html: string, keyboard: Array<Array<{ text: string; callback_data: string }>>): Promise<boolean> {
    try {
      await this.host.messages.editHtmlMessage(scopeId, messageId, html, keyboard);
      return true;
    } catch (error) {
      this.host.logger.warn('telegram.goal_edit_failed', { scopeId, messageId, error: formatUserError(error) });
      return false;
    }
  }

  private saveGoalCard(scopeId: string, providerProfileId: string, goal: ThreadGoal, messageId: number | null): void {
    this.host.store.saveGoalCard({
      scopeId,
      providerProfileId,
      threadId: goal.threadId,
      messageId,
      objective: goal.objective,
      status: goal.status,
      tokenBudget: goal.tokenBudget,
      tokensUsed: goal.tokensUsed,
      timeUsedSeconds: goal.timeUsedSeconds,
      createdAt: goal.createdAt,
      updatedAt: goal.updatedAt,
      renderedAt: Date.now(),
    });
  }

  private supportsGoals(): boolean {
    const capabilities = resolveEngineCapabilities(this.host.app.capabilities);
    return Boolean(capabilities.goals)
      && typeof this.host.app.getGoal === 'function'
      && typeof this.host.app.setGoal === 'function'
      && typeof this.host.app.clearGoal === 'function';
  }

  private async requireGetGoal(scopeId: string, threadId: string): Promise<ThreadGoal | null> {
    if (typeof this.host.app.getGoal !== 'function') {
      throw new Error('Goal API is unavailable');
    }
    return this.host.app.getGoal({ scopeId, threadId });
  }

  private async requireSetGoal(
    scopeId: string,
    input: { threadId: string; objective?: string | null; status?: ThreadGoalStatus | null; tokenBudget?: number | null },
  ): Promise<ThreadGoal> {
    if (typeof this.host.app.setGoal !== 'function') {
      throw new Error('Goal API is unavailable');
    }
    return this.host.app.setGoal({ scopeId, ...input });
  }

  private async requireClearGoal(scopeId: string, threadId: string): Promise<boolean> {
    if (typeof this.host.app.clearGoal !== 'function') {
      throw new Error('Goal API is unavailable');
    }
    return this.host.app.clearGoal({ scopeId, threadId });
  }

  private async handleUserFacingError(scopeId: string, locale: AppLocale, error: unknown): Promise<void> {
    const key = isGoalApiUnavailable(error) ? 'goal_unavailable' : 'bridge_error';
    await this.host.messages.sendMessage(scopeId, t(locale, key, { error: formatUserError(error) }));
  }
}

function validateObjective(objective: string): 'goal_objective_empty' | 'goal_objective_too_long' | null {
  if (!objective.trim()) {
    return 'goal_objective_empty';
  }
  if (objective.length > MAX_GOAL_OBJECTIVE_LENGTH) {
    return 'goal_objective_too_long';
  }
  return null;
}

function isGoalApiUnavailable(error: unknown): boolean {
  return error instanceof Error
    && /(method.*not found|unknown method|goal api is unavailable|features\.goals|does not support.*goal|goal.*unavailable)/i.test(error.message);
}

function normalizeGoalFromParams(params: unknown): ThreadGoal | null {
  const outer = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  const raw = (outer.goal && typeof outer.goal === 'object' ? outer.goal : outer) as Record<string, unknown>;
  const threadId = firstString(raw.threadId, raw.thread_id, outer.threadId, outer.thread_id);
  const status = normalizeGoalStatus(raw.status);
  if (!threadId || !status) {
    return null;
  }
  return {
    threadId,
    objective: typeof raw.objective === 'string' ? raw.objective : '',
    status,
    tokenBudget: optionalFiniteNumber(raw.tokenBudget ?? raw.token_budget),
    tokensUsed: optionalFiniteNumber(raw.tokensUsed ?? raw.tokens_used),
    timeUsedSeconds: optionalFiniteNumber(raw.timeUsedSeconds ?? raw.time_used_seconds),
    createdAt: optionalString(raw.createdAt ?? raw.created_at),
    updatedAt: optionalString(raw.updatedAt ?? raw.updated_at),
  };
}

function normalizeGoalStatus(value: unknown): ThreadGoalStatus | null {
  if (
    value === 'active'
    || value === 'paused'
    || value === 'blocked'
    || value === 'usageLimited'
    || value === 'budgetLimited'
    || value === 'complete'
  ) {
    return value;
  }
  return null;
}

function readThreadId(params: unknown): string | null {
  const outer = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  const goal = outer.goal && typeof outer.goal === 'object' ? outer.goal as Record<string, unknown> : {};
  return firstString(outer.threadId, outer.thread_id, goal.threadId, goal.thread_id);
}

function readProfileId(params: unknown): string | null {
  const outer = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  return firstString(outer.profileId, outer.profile_id);
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function optionalFiniteNumber(value: unknown): number | null {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}
