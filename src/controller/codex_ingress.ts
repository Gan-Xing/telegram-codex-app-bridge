import type { EngineNotification, EngineProvider, EngineServerRequest } from '../engine/types.js';
import { denyApproval, denyPermissions, describePermissions } from '../codex_app/permissions.js';
import { t } from '../i18n.js';
import type { Logger } from '../logger.js';
import type { BridgeStore } from '../store/database.js';
import { parseTelegramScopeId } from '../telegram/scope.js';
import { inferTelegramChatType } from './utils.js';
import { normalizeTurnActivityEvent } from './activity.js';
import type { ApprovalInputCoordinator } from './approval_input.js';
import type { GoalCoordinator } from './goal.js';
import type { GuidedPlanCoordinator } from './guided_plan.js';
import type { SettingsCoordinator } from './settings.js';
import type { TurnExecutionCoordinator } from './turn_execution.js';
import type { TurnLifecycleCoordinator } from './turn_lifecycle.js';
import type { ThreadSessionService } from './thread_session.js';
import type { TelegramMessageService } from './telegram_message_service.js';
import type { AppLocale } from '../types.js';
import type { TurnRegistry, RuntimeStatusStore } from './bridge_runtime.js';

interface CodexIngressHost {
  logger: Logger;
  store: BridgeStore;
  app: EngineProvider;
  turns: TurnRegistry;
  approvalsAndInputs: ApprovalInputCoordinator;
  goals: GoalCoordinator;
  guidedPlans: GuidedPlanCoordinator;
  turnExecution: TurnExecutionCoordinator;
  turnLifecycle: Pick<TurnLifecycleCoordinator, 'abandonTurnsByProfile'>;
  settings: SettingsCoordinator;
  sessions: ThreadSessionService;
  messages: TelegramMessageService;
  localeForChat: (scopeId: string) => AppLocale;
  runtimeStatus: RuntimeStatusStore;
  updateStatus: () => void;
}

export class CodexIngressRouter {
  constructor(private readonly host: CodexIngressHost) {}

  async handleNotification(notification: EngineNotification): Promise<void> {
    const activity = normalizeTurnActivityEvent(notification);
    if (activity) {
      const active = this.host.turns.get(activity.turnId);
      const { threadId, profileId } = notification.params ?? {};
      if (active && ((profileId && active.profileId && profileId !== active.profileId)
        || (threadId && threadId !== active.threadId))) return;
      await this.host.turnExecution.handleTurnActivityEvent(activity);
      return;
    }
    switch (notification.method) {
      case 'serverRequest/resolved': {
        const { threadId, requestId } = notification.params ?? {};
        if (typeof threadId === 'string' && (typeof requestId === 'number' || typeof requestId === 'string')) {
          await this.host.approvalsAndInputs.resolveServerRequest(threadId, String(requestId));
        }
        return;
      }
      case 'bridge/profile_disconnected': {
        const profileId = typeof notification.params?.profileId === 'string'
          ? notification.params.profileId.trim()
          : '';
        if (!profileId) {
          return;
        }
        this.host.goals.forgetProfile(profileId);
        this.host.sessions.detachProfile(profileId);
        const abandoned = await this.host.turnLifecycle.abandonTurnsByProfile(profileId);
        if (abandoned > 0) {
          this.host.logger.warn('codex.profile_turns_abandoned', { profileId, count: abandoned });
        }
        return;
      }
      case 'sessionConfigured': {
        const params = notification.params ?? {};
        const threadId = typeof params.session_id === 'string' ? params.session_id.trim() : '';
        if (!threadId) return;
        // A headless CLI assigns the real session ID only after its first
        // turn starts. Route by that turn, not by an as-yet unknown ID.
        const engine = this.host.app.engine;
        if (engine === 'claude' || engine === 'gemini') {
          const active = this.host.turns.get(params.turnId);
          if (active && !active.settling && active.threadId === params.threadId
            && active.threadId.startsWith(engine + '-local-')) {
            this.host.sessions.bindCliSession(active, threadId);
          }
          return;
        }
        const active = this.host.turns.findByThreadId(threadId);
        const scopeId = active?.scopeId ?? this.host.store.findChatIdByThreadId(threadId);
        if (!scopeId || (params.profileId && (this.host.store.getActiveProviderProfile(scopeId) !== params.profileId
          || this.host.store.getBinding(scopeId)?.threadId !== threadId))) {
          return;
        }
        this.host.sessions.handleSessionConfigured(scopeId, params);
        return;
      }
      case 'turn/started': {
        const { profileId, threadId, turn } = notification.params ?? {};
        const turnId = turn?.id;
        if (typeof profileId !== 'string' || typeof threadId !== 'string'
          || typeof turnId !== 'string' || !turnId || this.host.turns.has(turnId)) return;
        // Normal and queued turns, reviews and plans register with their own
        // metadata from the RPC response. Only adopt autonomous goal turns.
        const scopeId = this.host.goals.activeScope(profileId, threadId);
        if (!scopeId || this.host.sessions.isStartingTurn(scopeId)) return;
        const current = this.host.turns.findByScope(scopeId);
        if (current && (!current.settling || current.threadId !== threadId)) return;
        const { chatId, topicId } = parseTelegramScopeId(scopeId);
        this.host.turnExecution.launchRegisteredTurn(
          scopeId, chatId, inferTelegramChatType(chatId), topicId, threadId, turnId, 0, { profileId },
        );
        return;
      }
      case 'turn/plan/updated': {
        const params = notification.params as any;
        const turnId = typeof params?.turnId === 'string' ? params.turnId : null;
        if (!turnId) {
          return;
        }
        const active = this.host.turns.get(turnId);
        if (!active) {
          return;
        }
        await this.host.turnExecution.syncTurnPlan(active, params);
        return;
      }
      case 'thread/goal/updated': {
        await this.host.goals.handleGoalUpdated(notification.params);
        return;
      }
      case 'thread/goal/cleared': {
        await this.host.goals.handleGoalCleared(notification.params);
        return;
      }
      case 'item/plan/delta': {
        const params = notification.params as any;
        const turnId = typeof params?.turnId === 'string'
          ? params.turnId
          : typeof params?.turn_id === 'string'
            ? params.turn_id
            : null;
        const delta = typeof params?.delta === 'string' ? params.delta : null;
        if (!turnId || !delta) {
          return;
        }
        const active = this.host.turns.get(turnId);
        if (!active) {
          return;
        }
        active.planDraftText = `${active.planDraftText ?? ''}${delta}`;
        await this.host.guidedPlans.queuePlanRender(active);
        return;
      }
      case 'account/rateLimits/updated': {
        this.host.updateStatus();
        return;
      }
      case 'error': {
        this.host.runtimeStatus.setSerializedLastError(JSON.stringify(notification.params ?? {}));
        this.host.logger.error('codex.notification.error', notification.params);
        this.host.updateStatus();
      }
    }
  }

  async handleServerRequest(request: EngineServerRequest): Promise<void> {
    const params = request.params ?? {};
    const active = this.host.turns.get(params.turnId);
    const isPermissions = request.method === 'item/permissions/requestApproval';
    const denial = isPermissions ? denyPermissions() : denyApproval(params.availableDecisions);
    // Only let the Telegram owner of this live Codex turn decide. Requests
    // from another profile/turn must never fall back to a legacy binding.
    if (isPermissions || params.profileId) {
      if (!active || active.settling || active.threadId !== params.threadId
        || !params.profileId || active.profileId !== params.profileId
        || this.host.store.getActiveProviderProfile(active.scopeId) !== params.profileId
        || this.host.store.getBinding(active.scopeId)?.threadId !== params.threadId) {
        if (request.method.endsWith('/requestApproval')) await this.host.app.respond(request.id, denial);
        else await this.host.app.respondError(request.id, 'No matching active turn for this request');
        return;
      }
    }
    switch (request.method) {
      case 'item/permissions/requestApproval':
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval': {
        if (await this.host.turnExecution.rejectDraftOnlyApprovalRequestIfNeeded(request.id, params, denial)) return;
        if (this.host.app.isServerRequestPending?.(String(request.id)) === false) return;
        const kind = isPermissions ? 'permissions' : request.method === 'item/fileChange/requestApproval' ? 'fileChange' : 'command';
        if (kind === 'command' && ((params.additionalPermissions && !describePermissions(params.additionalPermissions))
          || (params.kind != null && !['command', 'writeStdin', 'humanCommand'].includes(params.kind)))) {
          await this.host.app.respond(request.id, denial, active?.scopeId);
          if (active) {
            await this.host.messages.sendMessage(active.scopeId, t(this.host.localeForChat(active.scopeId), 'permissions_denied'));
          }
          return;
        }
        await this.host.approvalsAndInputs.handleApprovalRequest(kind, request.id, params);
        return;
      }
      case 'item/tool/requestUserInput': {
        const threadId = String(params.threadId || '');
        const scopeId = active?.scopeId ?? (threadId ? this.host.store.findChatIdByThreadId(threadId) : null);
        if (!scopeId || !Array.isArray(params.questions) || params.questions.length === 0
          || params.questions.some((question: any) => question?.isSecret)) {
          await this.host.app.respondError(request.id, 'No safe Telegram prompt available for this input request');
          return;
        }
        if (!this.host.settings.shouldAllowInteractiveUserInput(scopeId)) {
          const locale = this.host.localeForChat(scopeId);
          await this.host.app.respondError(
            request.id,
            'Interactive requestUserInput is only available in plan mode for this chat.',
            scopeId,
          );
          await this.host.messages.sendMessage(scopeId, t(locale, 'input_plan_mode_only'));
          return;
        }
        await this.host.approvalsAndInputs.handlePendingUserInputRequest(request.id, params);
        return;
      }
      default:
        await this.host.app.respondError(request.id, `Unsupported server request: ${request.method}`);
    }
  }
}
