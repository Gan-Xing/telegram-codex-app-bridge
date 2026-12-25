import { parseThreadGoal } from '../codex_app/goal.js';
import { resolveEngineCapabilities, type EngineProvider } from '../engine/types.js';
import { t } from '../i18n.js';
import type { Logger } from '../logger.js';
import type { BridgeStore } from '../store/database.js';
import type { TelegramCallbackEvent, TelegramTextEvent } from '../telegram/gateway.js';
import type { AppLocale, ThreadBinding, ThreadGoal, ThreadGoalStatus } from '../types.js';
import { ScopeLockRegistry } from './bridge_runtime.js';
import { buildGoalKeyboard, formatGoalMessage } from './presentation.js';
import { isTelegramMessageGone, type TelegramMessageService } from './telegram_message_service.js';
import type { ThreadSessionService } from './thread_session.js';
import { formatUserError } from './utils.js';

const MAX_GOAL_OBJECTIVE_LENGTH = 4000;

type GoalAction = 'pause' | 'resume' | 'clear' | 'refresh';

interface GoalCoordinatorHost {
  store: BridgeStore;
  logger: Logger;
  app: Pick<EngineProvider, 'capabilities' | 'getGoal' | 'setGoal' | 'clearGoal'>;
  sessions: Pick<ThreadSessionService, 'createBinding' | 'ensureThreadReady' | 'configureGoal'>;
  messages: Pick<TelegramMessageService, 'sendMessage' | 'sendHtmlMessage' | 'editHtmlMessage'>;
  localeForChat: (scopeId: string) => AppLocale;
  answerCallback: (callbackQueryId: string, text: string) => Promise<void>;
}

export class GoalCoordinator {
  // Only an explicit Telegram activation owns native continuation turns.
  // A card from a previous connection or a read-only /goal is not consent.
  private readonly activeGoals = new Map<string, { scopeId: string; profileId: string }>();
  private readonly cardLocks = new ScopeLockRegistry();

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
      await this.clearCurrentGoal(event.scopeId, locale);
      return;
    }
    const blocked = this.activationBlock(event.scopeId, locale);
    if (blocked) {
      await this.host.messages.sendMessage(event.scopeId, blocked);
      return;
    }
    const editing = /^edit(?:\s|$)/i.test(raw);
    const objective = editing ? raw.slice(4).trim() : raw;
    await this.setGoalObjective(event.scopeId, locale, objective, editing ? 'goal_updated' : 'goal_set');
  }

  async handleCallback(
    event: TelegramCallbackEvent,
    action: GoalAction,
    locale: AppLocale,
    legacyProfile?: string,
    legacyThread?: string,
  ): Promise<void> {
    if (!this.supportsGoals()) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_unsupported'));
      return;
    }
    const providerProfileId = this.host.store.getActiveProviderProfile(event.scopeId);
    if (legacyProfile && legacyProfile !== encodeURIComponent(providerProfileId)) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_profile_mismatch'));
      return;
    }
    const binding = this.host.store.getBinding(event.scopeId);
    const card = binding ? this.host.store.getGoalCard(event.scopeId, providerProfileId, binding.threadId) : null;
    if (!binding || !card?.messageId || card.messageId !== event.messageId
      || (legacyThread && legacyThread !== encodeURIComponent(binding.threadId))) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_card_mismatch'));
      return;
    }
    const { threadId } = binding;
    if ((action === 'pause' && card.status !== 'active')
      || (action === 'resume' && (card.status === 'active' || card.status === 'complete'))) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_action_unavailable'));
      return;
    }
    const blocked = action === 'resume' && this.activationBlock(event.scopeId, locale);
    if (blocked) {
      await this.host.answerCallback(event.callbackQueryId, blocked);
      return;
    }
    try {
      await this.host.sessions.ensureThreadReady(event.scopeId, binding, false);
      if (action === 'clear') {
        const cleared = await this.clearGoal(event.scopeId, providerProfileId, threadId, locale);
        await this.host.answerCallback(event.callbackQueryId, t(locale, cleared ? 'goal_cleared' : 'goal_no_active_goal'));
        return;
      }
      if (action === 'refresh') {
        const goal = await this.requireGetGoal(event.scopeId, threadId);
        if (!goal) {
          await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_no_active_goal'));
          await this.retireCard(event.scopeId, providerProfileId, threadId, t(locale, 'goal_no_active_goal'));
          return;
        }
        await this.renderGoal(event.scopeId, providerProfileId, goal, 'refresh');
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_updated'));
        return;
      }
      const goal = await this.requireSetGoal(event.scopeId, {
        threadId,
        status: action === 'pause' ? 'paused' : 'active',
      });
      await this.renderGoal(event.scopeId, providerProfileId, goal);
      await this.host.answerCallback(event.callbackQueryId, t(locale, action === 'pause' ? 'goal_paused' : 'goal_resumed'));
    } catch (error) {
      await this.handleUserFacingError(event.scopeId, locale, error);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'goal_action_unavailable'));
    }
  }

  private activationBlock(scopeId: string, locale: AppLocale): string | null {
    const settings = this.host.store.getChatSettings(scopeId);
    if (settings?.collaborationMode === 'plan' && settings.confirmPlanBeforeExecute) {
      return t(locale, 'goal_requires_default_mode');
    }
    for (const session of this.host.store.listOpenPlanSessions(scopeId)) {
      if (session.state === 'awaiting_plan_confirmation') return t(locale, 'plan_confirmation_pending');
      if (session.state === 'recovery_required') return t(locale, 'plan_recovery_pending');
    }
    return null;
  }

  forgetProfile(profileId: string): void {
    for (const [key, owner] of this.activeGoals) {
      if (owner.profileId === profileId) this.activeGoals.delete(key);
    }
  }

  activeScope(profileId: string, threadId: string): string | null {
    const key = goalKey(profileId, threadId);
    const owner = this.activeGoals.get(key);
    if (!owner) return null;
    if (!this.isBound(owner.scopeId, profileId, threadId)) {
      this.activeGoals.delete(key);
      return null;
    }
    return owner.scopeId;
  }

  private isBound(scopeId: string, profileId: string, threadId: string): boolean {
    return this.host.store.getActiveProviderProfile(scopeId) === profileId
      && this.host.store.getBinding(scopeId)?.threadId === threadId;
  }

  async handleGoalUpdated(params: unknown): Promise<void> {
    const goal = parseThreadGoal(params);
    if (!goal) {
      return;
    }
    const providerProfileId = readProfileId(params);
    if (!providerProfileId) return;
    const scopeId = this.activeScope(providerProfileId, goal.threadId)
      ?? this.host.store.findGoalCardByThreadId(goal.threadId, providerProfileId)?.scopeId;
    if (goal.status !== 'active') this.activeGoals.delete(goalKey(providerProfileId, goal.threadId));
    if (scopeId && this.isBound(scopeId, providerProfileId, goal.threadId)) {
      await this.renderGoal(scopeId, providerProfileId, goal, 'notification');
    }
  }

  async handleGoalCleared(params: unknown): Promise<void> {
    const threadId = readThreadId(params);
    if (!threadId) {
      return;
    }
    const providerProfileId = readProfileId(params);
    if (!providerProfileId) return;
    const scopeId = this.activeScope(providerProfileId, threadId)
      ?? this.host.store.findGoalCardByThreadId(threadId, providerProfileId)?.scopeId;
    this.activeGoals.delete(goalKey(providerProfileId, threadId));
    if (scopeId) {
      await this.retireCard(scopeId, providerProfileId, threadId, t(this.host.localeForChat(scopeId), 'goal_cleared'));
    }
  }

  private async showCurrentGoal(scopeId: string, locale: AppLocale): Promise<void> {
    const binding = await this.resolveBinding(scopeId, false, locale);
    if (!binding) return;
    try {
      const goal = await this.requireGetGoal(scopeId, binding.threadId);
      if (!goal) {
        await this.retireCard(scopeId, this.host.store.getActiveProviderProfile(scopeId), binding.threadId, t(locale, 'goal_no_active_goal'));
        await this.host.messages.sendMessage(scopeId, t(locale, 'goal_no_active_goal'));
        return;
      }
      await this.renderGoal(scopeId, this.host.store.getActiveProviderProfile(scopeId), goal, 'refresh');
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
    const editing = successKey === 'goal_updated';
    const binding = await this.resolveBinding(scopeId, !editing, locale);
    if (!binding) return;
    const profileId = this.host.store.getActiveProviderProfile(scopeId);
    try {
      const current = editing ? await this.requireGetGoal(scopeId, binding.threadId) : null;
      if (editing && !current) {
        const message = t(locale, 'goal_no_active_goal');
        await this.retireCard(scopeId, profileId, binding.threadId, message);
        await this.host.messages.sendMessage(scopeId, message);
        return;
      }
      // Omit status on edits: never resume paused, blocked or completed work.
      const goal = await this.requireSetGoal(scopeId, {
        threadId: binding.threadId, objective, ...(!editing && { status: 'active' as const }),
      }, current?.status === 'active');
      await this.renderGoal(scopeId, profileId, goal);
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
    const blocked = status === 'active' && this.activationBlock(scopeId, locale);
    if (blocked) {
      await this.host.messages.sendMessage(scopeId, blocked);
      return;
    }
    const binding = await this.resolveBinding(scopeId, false, locale);
    if (!binding) return;
    try {
      const goal = await this.requireSetGoal(scopeId, { threadId: binding.threadId, status });
      await this.renderGoal(scopeId, this.host.store.getActiveProviderProfile(scopeId), goal);
      await this.host.messages.sendMessage(scopeId, t(locale, successKey));
    } catch (error) {
      await this.handleUserFacingError(scopeId, locale, error);
    }
  }

  private async clearCurrentGoal(scopeId: string, locale: AppLocale): Promise<void> {
    const binding = await this.resolveBinding(scopeId, false, locale);
    if (!binding) return;
    try {
      const cleared = await this.clearGoal(scopeId, this.host.store.getActiveProviderProfile(scopeId), binding.threadId, locale);
      await this.host.messages.sendMessage(scopeId, t(locale, cleared ? 'goal_cleared' : 'goal_no_active_goal'));
    } catch (error) {
      await this.handleUserFacingError(scopeId, locale, error);
    }
  }

  private async clearGoal(
    scopeId: string,
    providerProfileId: string,
    threadId: string,
    locale: AppLocale,
  ): Promise<boolean> {
    const cleared = await this.requireClearGoal(scopeId, threadId);
    await this.retireCard(scopeId, providerProfileId, threadId, t(locale, cleared ? 'goal_cleared' : 'goal_no_active_goal'));
    return cleared;
  }

  private retireCard(scopeId: string, profileId: string, threadId: string, text: string): Promise<void> {
    this.activeGoals.delete(goalKey(profileId, threadId));
    return this.cardLocks.withLock(scopeId, async () => {
      const cached = this.host.store.getGoalCard(scopeId, profileId, threadId);
      this.host.store.removeGoalCard(scopeId, profileId, threadId);
      if (cached?.messageId) await this.editOrForget(scopeId, cached.messageId, text, []);
    });
  }

  private async resolveBinding(scopeId: string, createIfMissing: boolean, locale: AppLocale): Promise<ThreadBinding | null> {
    try {
      const existing = this.host.store.getBinding(scopeId);
      if (!existing) {
        if (createIfMissing) return await this.host.sessions.createBinding(scopeId, null);
        await this.host.messages.sendMessage(scopeId, t(locale, 'goal_no_thread_bound'));
        return null;
      }
      return await this.host.sessions.ensureThreadReady(scopeId, existing, createIfMissing);
    } catch (error) {
      await this.handleUserFacingError(scopeId, locale, error);
      return null;
    }
  }

  private renderGoal(
    scopeId: string, providerProfileId: string, goal: ThreadGoal,
    source: 'mutation' | 'notification' | 'refresh' = 'mutation',
  ): Promise<void> {
    return this.cardLocks.withLock(scopeId, async () => {
      if (!this.isBound(scopeId, providerProfileId, goal.threadId)) return;
      const existing = this.host.store.getGoalCard(scopeId, providerProfileId, goal.threadId);
      if (source === 'notification' && !existing?.messageId) return;
      // A mutation and its notification can arrive in either order. Only
      // explicit refreshes should re-send an identical card (e.g. after deletion).
      if (source !== 'refresh' && existing?.messageId
        && existing.status === goal.status && existing.objective === goal.objective
        && existing.tokensUsed === goal.tokensUsed && existing.tokenBudget === goal.tokenBudget
        && existing.timeUsedSeconds === goal.timeUsedSeconds && existing.updatedAt === goal.updatedAt
        && existing.createdAt === goal.createdAt) return;
      const locale = this.host.localeForChat(scopeId);
      const html = formatGoalMessage(locale, goal);
      const keyboard = buildGoalKeyboard(locale, goal);
      let messageId = existing?.messageId;
      if (!messageId || !await this.editOrForget(scopeId, messageId, html, keyboard, true)) {
        messageId = await this.host.messages.sendHtmlMessage(scopeId, html, keyboard);
      }
      this.saveGoalCard(scopeId, providerProfileId, goal, messageId);
    });
  }

  private async editOrForget(
    scopeId: string, messageId: number, html: string,
    keyboard: Array<Array<{ text: string; callback_data: string }>>, replacing = false,
  ): Promise<boolean> {
    try {
      await this.host.messages.editHtmlMessage(scopeId, messageId, html, keyboard);
      return true;
    } catch (error) {
      this.host.logger.warn('telegram.goal_edit_failed', { scopeId, messageId, error: formatUserError(error) });
      if (replacing && !isTelegramMessageGone(error)) throw error;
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
    const goal = await this.host.app.getGoal({ scopeId, threadId });
    if (goal && goal.threadId !== threadId) throw new Error('Goal thread mismatch');
    if (goal?.status !== 'active') {
      this.activeGoals.delete(goalKey(this.host.store.getActiveProviderProfile(scopeId), threadId));
    }
    return goal;
  }

  private async requireSetGoal(
    scopeId: string,
    input: { threadId: string; objective?: string | null; status?: ThreadGoalStatus | null; tokenBudget?: number | null },
    editingActiveGoal = false,
  ): Promise<ThreadGoal> {
    if (typeof this.host.app.setGoal !== 'function') {
      throw new Error('Goal API is unavailable');
    }
    const profileId = this.host.store.getActiveProviderProfile(scopeId);
    const key = goalKey(profileId, input.threadId);
    const previous = this.activeGoals.get(key);
    const owner = { scopeId, profileId };
    if (input.status === 'active' || editingActiveGoal) {
      await this.host.sessions.configureGoal(scopeId, input.threadId);
      // Codex can emit turn/started before the set response or the first card.
      this.activeGoals.set(key, owner);
    }
    try {
      const goal = await this.host.app.setGoal({ scopeId, ...input });
      if (goal.status !== 'active') this.activeGoals.delete(key);
      return goal;
    } catch (error) {
      if (this.activeGoals.get(key) === owner) {
        if (previous) this.activeGoals.set(key, previous);
        else this.activeGoals.delete(key);
      }
      throw error;
    }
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
  if (Array.from(objective).length > MAX_GOAL_OBJECTIVE_LENGTH) {
    return 'goal_objective_too_long';
  }
  return null;
}

function isGoalApiUnavailable(error: unknown): boolean {
  return error instanceof Error
    && /(method.*not found|unknown method|goal api is unavailable|features\.goals|does not support.*goal|goal.*unavailable)/i.test(error.message);
}

function goalKey(profileId: string, threadId: string): string {
  return JSON.stringify([profileId, threadId]);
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
