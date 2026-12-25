import { parseCommand } from './commands.js';
import { isDefaultTelegramScope, resolveTelegramAddressing } from '../telegram/addressing.js';
import type { TelegramCallbackEvent, TelegramTextEvent } from '../telegram/gateway.js';
import { getTelegramCommands, t } from '../i18n.js';
import type { AppConfig } from '../config.js';
import type {
  CodexAccountManager,
  CodexAccountSummary,
  CodexPendingLoginSummary,
} from '../codex_app/account_manager.js';
import {
  resolveCodexProfileReasoningEffortSupport,
  resolveCodexProfileServiceTierSupport,
  resolveCodexProviderProfile,
} from '../codex_profiles.js';
import { resolveEngineCapabilities, type EngineCapabilities } from '../engine/types.js';
import type { BridgeStore } from '../store/database.js';
import type { AppLocale, ThreadBinding } from '../types.js';
import type { TurnRegistry } from './bridge_runtime.js';
import type { AttachmentBatchCoordinator } from './attachment_batch.js';
import type { ApprovalInputCoordinator, ApprovalAction } from './approval_input.js';
import type { GoalCoordinator } from './goal.js';
import type { GuidedPlanCoordinator, PlanRecoveryAction, PlanSessionAction } from './guided_plan.js';
import type { ThreadPanelCoordinator } from './thread_panel.js';
import type { TurnQueueCoordinator } from './turn_queue.js';
import type { TurnExecutionCoordinator } from './turn_execution.js';
import type { TurnGuidanceCoordinator } from './turn_guidance.js';
import type { SettingsCoordinator } from './settings.js';
import type { ServiceControlCoordinator } from './service_control.js';
import type { ThreadSessionService } from './thread_session.js';
import type { StatusCommandCoordinator } from './status_command.js';
import type { TelegramMessageService } from './telegram_message_service.js';
import { formatUserError, isThreadNotFoundError } from './utils.js';
import { formatModelDisplayName, formatServiceTierLabel } from './presentation.js';

interface TelegramIngressHost {
  config: AppConfig;
  store: BridgeStore;
  turns: TurnRegistry;
  attachmentBatches: AttachmentBatchCoordinator;
  approvalsAndInputs: ApprovalInputCoordinator;
  goals: GoalCoordinator;
  guidedPlans: GuidedPlanCoordinator;
  threadPanels: ThreadPanelCoordinator;
  queue: TurnQueueCoordinator;
  turnExecution: TurnExecutionCoordinator;
  turnGuidance: TurnGuidanceCoordinator;
  settings: SettingsCoordinator;
  serviceControl: ServiceControlCoordinator;
  sessions: ThreadSessionService;
  statusCommand: StatusCommandCoordinator;
  messages: TelegramMessageService;
  codexAccounts: CodexAccountManager | null;
  restartEngineAfterAccountSwitch: () => Promise<void>;
  providerCapabilities: EngineCapabilities;
  localeForChat: (scopeId: string, languageCode?: string | null) => AppLocale;
  botUsername: () => string | null;
  answerCallback: (callbackQueryId: string, text: string) => Promise<void>;
}

type CommandHandler = (event: TelegramTextEvent, locale: AppLocale, args: string[]) => Promise<void>;

export class TelegramIngressRouter {
  private readonly commandHandlers: Record<string, CommandHandler>;
  private readonly callbackRoutes: Array<{
    pattern: RegExp;
    handle: (event: TelegramCallbackEvent, match: RegExpExecArray, locale: AppLocale) => Promise<void>;
  }>;

  constructor(private readonly host: TelegramIngressHost) {
    this.commandHandlers = {
      start: (event, locale) => this.showHelp(event.scopeId, locale),
      help: (event, locale) => this.showHelp(event.scopeId, locale),
      status: (event, locale) => this.host.statusCommand.showStatus(event.scopeId, locale),
      login: (event, locale, args) => this.handleLoginCommand(event, locale, args),
      where: (event, locale) => this.host.settings.showWherePanel(event.scopeId, undefined, locale),
      threads: (event, locale, args) => {
        const query = parseThreadsCommandArgs(args);
        return this.host.threadPanels.showThreadsPanel(event.scopeId, undefined, query.searchTerm, locale, { archived: query.archived });
      },
      open: (event, locale, args) => this.handleOpenCommand(event.scopeId, locale, args),
      new: (event, locale, args) => this.handleNewCommand(event.scopeId, locale, args),
      provider: (event, locale, args) => this.host.settings.handleProviderCommand(event, locale, args),
      model: (event, locale, args) => this.host.settings.handleModelCommand(event, locale, args),
      models: (event, locale) => this.host.settings.showModelSettingsPanel(event.scopeId, undefined, locale),
      tier: (event, locale, args) => this.host.settings.handleTierCommand(event, locale, args),
      fast: (event, locale, args) => this.host.settings.handleFastCommand(event, locale, args),
      mode: (event, locale, args) => this.host.settings.handleModeCommand(event, locale, args),
      settings: (event, locale) => this.host.settings.showSettingsHomePanel(event.scopeId, undefined, locale),
      reconnect: (event, locale) => this.host.serviceControl.reconnect(event.scopeId, locale),
      restart: (event, locale) => this.host.serviceControl.restart(event.scopeId, locale),
      queue: (event, locale, args) => this.host.queue.handleQueueCommand(event, locale, args),
      guide: (event, locale, args) => this.host.turnGuidance.handleGuideCommand(event, locale, args),
      review: (event, locale, args) => this.host.turnExecution.handleReviewCommand(event, locale, args),
      goal: (event, locale, args) => this.host.goals.handleCommand(event, locale, args),
      permissions: (event, locale) => this.host.settings.showAccessSettingsPanel(event.scopeId, undefined, locale),
      access: (event, locale) => this.host.settings.showAccessSettingsPanel(event.scopeId, undefined, locale),
      plan: (event, locale, args) => this.host.settings.handlePlanAliasCommand(event, locale, args),
      effort: (event, locale, args) => this.host.settings.handleEffortCommand(event, locale, args),
      reveal: (event, locale) => this.handleRevealCommand(event.scopeId, locale),
      focus: (event, locale) => this.handleRevealCommand(event.scopeId, locale),
      stop: (event, locale) => this.host.turnExecution.handleInterruptCommand(event.scopeId, locale).then(() => undefined),
      interrupt: (event, locale) => this.host.turnExecution.handleInterruptCommand(event.scopeId, locale).then(() => undefined),
    };
    this.callbackRoutes = [
      {
        pattern: /^turn:interrupt:(.+)$/,
        handle: (event, match, locale) => this.host.turnExecution.handleTurnInterruptCallback(event, match[1]!, locale),
      },
      {
        pattern: /^thread:open:(.+)$/,
        handle: (event, match, locale) => this.host.threadPanels.handleThreadOpenCallback(event, match[1]!, locale),
      },
      {
        pattern: /^thread:rename:(start|confirm|cancel):(.+)$/,
        handle: (event, match, locale) => this.host.threadPanels.handleThreadRenameCallback(
          event,
          match[1]! as 'start' | 'confirm' | 'cancel',
          match[2]!,
          locale,
        ),
      },
      {
        pattern: /^thread:list:(prev|next|clear)$/,
        handle: (event, match, locale) => this.host.threadPanels.handleThreadListNavigationCallback(
          event,
          match[1]! as 'prev' | 'next' | 'clear',
          locale,
        ),
      },
      {
        pattern: /^thread:list:view:(active|archived)$/,
        handle: (event, match, locale) => this.host.threadPanels.handleThreadListNavigationCallback(
          event,
          match[1]! as 'active' | 'archived',
          locale,
        ),
      },
      {
        pattern: /^thread:(archive|unarchive):(start|confirm|cancel):(.+)$/,
        handle: (event, match, locale) => this.host.threadPanels.handleThreadArchiveCallback(
          event,
          match[1]! as 'archive' | 'unarchive',
          match[2]! as 'start' | 'confirm' | 'cancel',
          match[3]!,
          locale,
        ),
      },
      {
        pattern: /^nav:(models|provider|mode|threads|reveal|permissions)$/,
        handle: (event, match, locale) => this.host.settings.handleNavigationCallback(
          event,
          match[1]! as 'models' | 'provider' | 'mode' | 'threads' | 'reveal' | 'permissions',
          locale,
        ),
      },
      {
        pattern: /^settings:provider:(.+)$/,
        handle: (event, match, locale) => this.host.settings.handleProviderSettingsCallback(
          event,
          match[1]!,
          locale,
        ),
      },
      {
        pattern: /^settings:(plan-gate|queue|history):(on|off)$/,
        handle: (event, match, locale) => this.host.settings.handleGuidedPlanSettingsCallback(
          event,
          match[1]! as 'plan-gate' | 'queue' | 'history',
          match[2]! as 'on' | 'off',
          locale,
        ),
      },
      {
        pattern: /^settings:(model|effort|variant|tier|mode|access):(.+)$/,
        handle: (event, match, locale) => this.host.settings.handleSettingsCallback(
          event,
          match[1]! as 'model' | 'effort' | 'variant' | 'tier' | 'mode' | 'access',
          match[2]!,
          locale,
        ),
      },
      {
        pattern: /^plan:([a-f0-9]+):(confirm|revise|cancel)$/,
        handle: (event, match, locale) => this.host.guidedPlans.handlePlanSessionCallback(
          event,
          match[1]!,
          match[2]! as PlanSessionAction,
          locale,
        ),
      },
      {
        pattern: /^recover:([a-f0-9]+):(continue|show|cancel)$/,
        handle: (event, match, locale) => this.host.guidedPlans.handlePlanRecoveryCallback(
          event,
          match[1]!,
          match[2]! as PlanRecoveryAction,
          locale,
        ),
      },
      {
        pattern: /^goal:([^:]+):([^:]+):(pause|resume|clear|refresh)$/,
        handle: (event, match, locale) => this.host.goals.handleCallback(
          event,
          decodeURIComponent(match[1]!),
          decodeURIComponent(match[2]!),
          match[3]! as 'pause' | 'resume' | 'clear' | 'refresh',
          locale,
        ),
      },
      {
        pattern: /^guidance:([a-f0-9]+):(steer|keep)$/,
        handle: (event, match, locale) => this.host.turnGuidance.handleQueuedGuidanceCallback(
          event,
          match[1]!,
          match[2]! as 'steer' | 'keep',
          locale,
        ),
      },
      {
        pattern: /^queue:(next|clear)$/,
        handle: (event, match, locale) => this.host.queue.handleQueueCallback(event, match[1]! as 'next' | 'clear', locale),
      },
      {
        pattern: /^attach:([a-f0-9]+):(next|analyze|clear)$/,
        handle: (event, match, locale) => this.host.attachmentBatches.handleAttachmentBatchCallback(
          event,
          match[1]!,
          match[2]! as 'next' | 'analyze' | 'clear',
          locale,
        ).then(() => undefined),
      },
      {
        pattern: /^input:([a-f0-9]+):(other|back|cancel|submit|edit:\d+|option:\d+)$/,
        handle: (event, match, locale) => this.host.approvalsAndInputs.handlePendingUserInputCallback(event, match[1]!, match[2]!, locale).then(() => undefined),
      },
      {
        pattern: /^approval:([a-f0-9]+):(accept|session|deny|details|back)$/,
        handle: (event, match, locale) => this.host.approvalsAndInputs.handleApprovalCallback(
          event,
          match[1]!,
          match[2]! as ApprovalAction | 'details' | 'back',
          locale,
        ).then(() => undefined),
      },
    ];
  }

  async handleText(event: TelegramTextEvent): Promise<void> {
    const scopeId = event.scopeId;
    const locale = this.host.localeForChat(scopeId, event.languageCode);
    this.host.store.insertAudit('inbound', scopeId, 'telegram.message', event.text);
    const command = event.attachments.length === 0 ? parseCommand(event.text) : null;
    const decision = resolveTelegramAddressing({
      text: event.text,
      attachmentsCount: event.attachments.length,
      entities: event.entities,
      command,
      botUsername: this.host.botUsername(),
      isDefaultTopic: isDefaultTelegramScope({
        chatType: event.chatType,
        allowedChatId: this.host.config.tgAllowedChatId,
        allowedTopicId: this.host.config.tgAllowedTopicId,
        topicId: event.topicId,
      }),
      replyToBot: event.replyToBot,
    });
    if (decision.kind === 'ignore') {
      return;
    }
    if (decision.kind === 'command') {
      await this.handleCommand(event, locale, decision.command.name, decision.command.args);
      return;
    }
    if (await this.host.approvalsAndInputs.handlePendingUserInputText(scopeId, decision.text, locale)) {
      return;
    }
    if (await this.host.threadPanels.handleThreadRenameText(scopeId, decision.text, locale)) {
      return;
    }
    if (event.attachments.length > 0) {
      const existingBinding = this.host.store.getBinding(scopeId);
      const binding = existingBinding
        ? await this.host.sessions.ensureThreadReady(scopeId, existingBinding)
        : await this.host.sessions.createBinding(scopeId, null);
      await this.host.messages.sendTyping(scopeId);
      await this.host.attachmentBatches.handleInboundAttachmentMessage(event, binding, decision.text, locale);
      return;
    }
    const awaitingPlanConfirmation = this.host.guidedPlans.getAwaitingPlanConfirmationSession(scopeId);
    if (awaitingPlanConfirmation) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'plan_confirmation_pending'));
      return;
    }
    const recoveryRequiredSession = this.host.store.listOpenPlanSessions(scopeId)
      .find((session) => session.state === 'recovery_required') ?? null;
    if (recoveryRequiredSession) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'plan_recovery_pending'));
      return;
    }
    if (await this.host.attachmentBatches.handleTextWithPendingBatch({ ...event, text: decision.text }, decision.text, locale)) {
      return;
    }
    const activeTurn = this.host.turns.findByScope(scopeId);
    if (activeTurn) {
      const settings = this.host.store.getChatSettings(scopeId);
      if (!(settings?.autoQueueMessages ?? true)) {
        await this.host.messages.sendMessage(scopeId, t(locale, 'another_turn_running'));
        return;
      }
      await this.host.messages.sendTyping(scopeId);
      const queuedRecord = await this.host.queue.enqueueTurnInput(
        this.host.sessions.resolveActiveTurnBinding(scopeId, activeTurn),
        { ...event, text: decision.text },
        locale,
      );
      await this.host.turnGuidance.maybeOfferQueuedGuidancePrompt(queuedRecord, activeTurn.turnId, locale);
      return;
    }

    const existingBinding = this.host.store.getBinding(scopeId);
    const binding = existingBinding
      ? await this.host.sessions.ensureThreadReady(scopeId, existingBinding)
      : await this.host.sessions.createBinding(scopeId, null);
    await this.host.messages.sendTyping(scopeId);
    const input = await this.host.sessions.buildTurnInput(binding, { ...event, text: decision.text }, locale);
    await this.host.turnExecution.startIncomingTurn(scopeId, event.chatId, event.chatType, event.topicId, binding, input);
  }

  async handleCommand(event: TelegramTextEvent, locale: AppLocale, name: string, args: string[]): Promise<void> {
    const handler = this.commandHandlers[name];
    if (!handler) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'unknown_command', { name }));
      return;
    }
    if (!this.isCommandSupported(name)) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'command_not_supported', { name }));
      return;
    }
    await handler(event, locale, args);
  }

  async handleCallback(event: TelegramCallbackEvent): Promise<void> {
    const locale = this.host.localeForChat(event.scopeId, event.languageCode);
    if (event.data === 'settings:home') {
      await this.host.settings.showSettingsHomePanel(event.scopeId, event.messageId, locale);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'opened_settings_home'));
      return;
    }
    for (const route of this.callbackRoutes) {
      const match = route.pattern.exec(event.data);
      if (!match) {
        continue;
      }
      await route.handle(event, match, locale);
      return;
    }
    await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
  }

  private async showHelp(scopeId: string, locale: AppLocale): Promise<void> {
    const commands = getTelegramCommands(locale, this.host.config.bridgeEngine, { restart: this.supportsRestartCommand() })
      .map((entry) => `/${entry.command}`);
    const trailer = [
      ...(this.host.config.bridgeEngine === 'codex' ? [t(locale, 'help_advanced_aliases')] : []),
      t(locale, 'help_plain_text_hint'),
    ];
    await this.host.messages.sendMessage(scopeId, [
      t(locale, 'help_commands_title'),
      ...commands,
      ...trailer,
    ].join('\n'));
  }

  private async handleOpenCommand(scopeId: string, locale: AppLocale, args: string[]): Promise<void> {
    const target = Number.parseInt(args[0] || '', 10);
    if (!Number.isFinite(target)) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'usage_open'));
      return;
    }
    const thread = this.host.store.getCachedThread(scopeId, target);
    if (!thread) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'unknown_cached_thread'));
      return;
    }
    let binding: ThreadBinding;
    try {
      binding = await this.host.sessions.bindCachedThread(scopeId, thread.threadId);
    } catch (error) {
      if (isThreadNotFoundError(error)) {
        await this.host.messages.sendMessage(scopeId, t(locale, 'cached_thread_unavailable'));
        return;
      }
      throw error;
    }
    const settings = this.host.store.getChatSettings(scopeId);
    const capabilities = this.resolveEffectiveCapabilities(scopeId);
    const lines = [
      t(locale, 'bound_to_thread', { threadId: binding.threadId }),
      t(locale, 'line_title', { value: thread.name || thread.preview || t(locale, 'empty') }),
      t(locale, 'status_configured_model', { value: formatModelDisplayName(settings?.model) ?? t(locale, 'server_default') }),
      ...(capabilities.reasoningEffort
        ? [t(locale, 'status_configured_effort', { value: settings?.reasoningEffort ?? t(locale, 'server_default') })]
        : []),
      ...(capabilities.serviceTier
        ? [t(locale, 'status_configured_service_tier', { value: formatServiceTierLabel(locale, settings?.serviceTier ?? null) })]
        : []),
      t(locale, 'line_cwd', { value: binding.cwd ?? this.host.config.defaultCwd }),
    ];
    if (this.host.config.codexAppSyncOnOpen) {
      const revealError = await this.host.sessions.tryRevealThread(scopeId, binding.threadId, 'open');
      lines.push(revealError ? t(locale, 'codex_sync_failed', { error: revealError }) : t(locale, 'opened_in_codex'));
    }
    await this.host.messages.sendMessage(scopeId, lines.join('\n'));
    await this.host.threadPanels.renderThreadHistoryPreview(scopeId, binding.threadId, locale);
  }

  private async handleLoginCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    const accounts = this.host.codexAccounts;
    if (!accounts) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'login_unsupported'));
      return;
    }
    const action = String(args[0] ?? '').trim().toLowerCase();
    if (!action) {
      await this.handleLoginStartOrStatusCommand(event.scopeId, locale, accounts);
      return;
    }
    if (action === 'list') {
      await this.handleLoginListCommand(event.scopeId, locale, accounts);
      return;
    }
    if (action === 'cancel') {
      const cancelled = await accounts.cancelPendingLogin();
      await this.host.messages.sendMessage(event.scopeId, t(locale, cancelled ? 'login_cancelled' : 'login_no_pending'));
      return;
    }
    if (/^\d+$/u.test(action)) {
      await this.handleLoginSwitchCommand(event.scopeId, locale, accounts, Number.parseInt(action, 10));
      return;
    }
    await this.host.messages.sendMessage(event.scopeId, t(locale, 'login_usage'));
  }

  private async handleLoginStartOrStatusCommand(
    scopeId: string,
    locale: AppLocale,
    accounts: CodexAccountManager,
  ): Promise<void> {
    try {
      const refreshResult = await accounts.refreshPendingLogin();
      if (refreshResult?.status === 'completed') {
        await this.restartEngineAfterCompletedLoginIfIdle(scopeId, locale);
        await this.host.messages.sendMessage(scopeId, [
          t(locale, 'login_completed'),
          ...this.renderLoginAccountLines(locale, refreshResult.account, true),
          t(locale, 'login_completed_next'),
        ].join('\n'));
        return;
      }
      if (refreshResult?.status === 'pending') {
        await this.host.messages.sendMessage(scopeId, this.renderPendingLoginLines(locale, refreshResult.pendingLogin, true).join('\n'));
        return;
      }
      if (refreshResult?.status === 'failed') {
        await this.host.messages.sendMessage(scopeId, t(locale, 'login_start_failed', { error: formatUserError(refreshResult.error) }));
        return;
      }
      const pendingLogin = await accounts.startDeviceLogin({ requestedByScope: scopeId });
      await this.host.messages.sendMessage(scopeId, this.renderPendingLoginLines(locale, pendingLogin, true).join('\n'));
    } catch (error) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'login_start_failed', { error: formatUserError(error) }));
    }
  }

  private async handleLoginListCommand(
    scopeId: string,
    locale: AppLocale,
    accounts: CodexAccountManager,
  ): Promise<void> {
    const refreshResult = await accounts.refreshPendingLogin();
    if (refreshResult?.status === 'completed') {
      await this.restartEngineAfterCompletedLoginIfIdle(scopeId, locale);
    }
    const listing = await accounts.listAccounts();
    const lines = [t(locale, 'login_list_title', { count: listing.accounts.length })];
    if (listing.accounts.length === 0) {
      lines.push(t(locale, 'login_list_empty'));
      lines.push(t(locale, 'login_list_empty_hint'));
    } else {
      for (const [index, account] of listing.accounts.entries()) {
        lines.push(this.formatLoginListItem(locale, index, account));
      }
      lines.push(t(locale, 'login_list_switch_hint'));
    }
    if (refreshResult?.status === 'completed') {
      lines.push('');
      lines.push(t(locale, 'login_completed'));
      lines.push(...this.renderLoginAccountLines(locale, refreshResult.account, true));
    } else if (listing.pendingLogin) {
      lines.push('');
      lines.push(...this.renderPendingLoginLines(locale, listing.pendingLogin, false));
    }
    await this.host.messages.sendMessage(scopeId, lines.join('\n'));
  }

  private async handleLoginSwitchCommand(
    scopeId: string,
    locale: AppLocale,
    accounts: CodexAccountManager,
    index: number,
  ): Promise<void> {
    if (!Number.isFinite(index) || index < 1) {
      await this.host.messages.sendMessage(scopeId, [
        t(locale, 'login_switch_invalid_index', { index }),
        t(locale, 'login_switch_usage'),
      ].join('\n'));
      return;
    }
    if (this.host.turns.count() > 0) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'login_switch_blocked'));
      return;
    }
    try {
      const result = await accounts.switchAccountByIndex(index);
      await this.host.restartEngineAfterAccountSwitch();
      await this.host.messages.sendMessage(scopeId, [
        t(locale, 'login_switch_success'),
        ...this.renderLoginAccountLines(locale, result.account, true),
        t(locale, 'login_auth_path', { value: result.authPath }),
        ...(result.refreshed ? [t(locale, 'login_switch_refreshed')] : []),
        t(locale, 'login_reconnected'),
        t(locale, 'login_switch_thread_notice'),
      ].join('\n'));
    } catch (error) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'login_switch_failed', { error: formatUserError(error) }));
    }
  }

  private async restartEngineAfterCompletedLoginIfIdle(scopeId: string, locale: AppLocale): Promise<void> {
    if (this.host.turns.count() > 0) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'login_completed_reconnect_skipped'));
      return;
    }
    await this.host.restartEngineAfterAccountSwitch();
  }

  private renderPendingLoginLines(locale: AppLocale, pendingLogin: CodexPendingLoginSummary | null, includeContinueHint: boolean): string[] {
    if (!pendingLogin) {
      return [t(locale, 'login_no_pending')];
    }
    const lines = [
      t(locale, 'login_pending_title'),
      t(locale, 'login_url', { value: pendingLogin.verificationUriComplete ?? pendingLogin.verificationUri }),
      t(locale, 'login_user_code', { value: pendingLogin.userCode }),
      t(locale, 'login_expires_at', { value: new Date(pendingLogin.expiresAt).toISOString() }),
      t(locale, 'login_global_notice'),
    ];
    if (includeContinueHint) {
      lines.push(t(locale, 'login_pending_next'));
    }
    return lines;
  }

  private renderLoginAccountLines(locale: AppLocale, account: CodexAccountSummary | null, includePrefix: boolean): string[] {
    if (!account) {
      return [];
    }
    const lines = [
      includePrefix
        ? t(locale, 'login_account', { value: this.formatLoginAccountIdentity(account) })
        : this.formatLoginAccountIdentity(account),
    ];
    const planType = account.planType ?? account.plan ?? null;
    if (planType) {
      lines.push(t(locale, 'login_plan', { value: planType }));
    }
    return lines;
  }

  private formatLoginListItem(locale: AppLocale, index: number, account: CodexAccountSummary): string {
    const markers = account.isActive ? [`${t(locale, 'login_active_marker')}`] : [];
    const suffix = markers.length > 0 ? ` (${markers.join(', ')})` : '';
    return `${index + 1}. ${this.formatLoginAccountIdentity(account)}${suffix}`;
  }

  private formatLoginAccountIdentity(account: CodexAccountSummary): string {
    const primary = account.email ?? account.name ?? account.accountId ?? account.label ?? account.id;
    const details = [
      account.planType ?? account.plan ?? null,
      account.accountId ? `id:${account.accountId.slice(0, 8)}` : null,
    ].filter((value, index, values): value is string => Boolean(value) && values.indexOf(value) === index);
    return details.length > 0 ? `${primary} (${details.join(', ')})` : primary;
  }

  private async handleNewCommand(scopeId: string, locale: AppLocale, args: string[]): Promise<void> {
    const cwd = args.join(' ').trim() || this.host.config.defaultCwd;
    const binding = await this.host.sessions.createBinding(scopeId, cwd);
    const settings = this.host.store.getChatSettings(scopeId);
    const capabilities = this.resolveEffectiveCapabilities(scopeId);
    await this.host.messages.sendMessage(scopeId, [
      t(locale, 'started_new_thread', { threadId: binding.threadId }),
      t(locale, 'line_cwd', { value: binding.cwd ?? cwd }),
      t(locale, 'status_configured_model', { value: formatModelDisplayName(settings?.model) ?? t(locale, 'server_default') }),
      ...(capabilities.reasoningEffort
        ? [t(locale, 'status_configured_effort', { value: settings?.reasoningEffort ?? t(locale, 'server_default') })]
        : []),
      ...(capabilities.serviceTier
        ? [t(locale, 'status_configured_service_tier', { value: formatServiceTierLabel(locale, settings?.serviceTier ?? null) })]
        : []),
    ].join('\n'));
  }

  private async handleRevealCommand(scopeId: string, locale: AppLocale): Promise<void> {
    if (this.host.config.bridgeEngine !== 'codex') {
      await this.host.messages.sendMessage(scopeId, t(locale, 'reveal_not_supported'));
      return;
    }
    const binding = this.host.store.getBinding(scopeId);
    if (!binding) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'no_thread_bound_reveal'));
      return;
    }
    const readyBinding = await this.host.sessions.ensureThreadReady(scopeId, binding);
    const revealError = await this.host.sessions.tryRevealThread(scopeId, readyBinding.threadId, 'reveal');
    if (revealError) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'failed_open_codex', { error: revealError }));
      return;
    }
    await this.host.messages.sendMessage(scopeId, t(locale, 'opened_thread_in_codex', { threadId: readyBinding.threadId }));
  }

  private isCommandSupported(name: string): boolean {
    const capabilities = resolveEngineCapabilities(this.host.providerCapabilities);
    switch (name) {
      case 'threads':
      case 'open':
        return capabilities.threads;
      case 'guide':
        return capabilities.steerActiveTurn;
      case 'review':
        return this.host.config.bridgeEngine === 'codex';
      case 'goal':
        return this.host.config.bridgeEngine === 'codex';
      case 'reveal':
      case 'focus':
        return capabilities.reveal;
      case 'reconnect':
        return capabilities.reconnect;
      case 'login':
        return this.host.config.bridgeEngine === 'codex' && Boolean(this.host.codexAccounts);
      case 'restart':
        return this.supportsRestartCommand();
      case 'mode':
        return this.host.config.bridgeEngine === 'gemini' || capabilities.guidedPlan === 'full';
      case 'provider':
        return this.host.config.bridgeEngine === 'codex' && this.host.config.codexProviderProfiles.length > 1;
      case 'plan':
        return capabilities.guidedPlan === 'full';
      case 'permissions':
      case 'access':
        return capabilities.approvals !== 'none';
      case 'tier':
      case 'fast':
        return capabilities.serviceTier;
      case 'effort':
        return capabilities.reasoningEffort;
      default:
        return true;
    }
  }

  private supportsRestartCommand(): boolean {
    return (this.host.config.platform?.restartMode ?? 'service') !== 'none';
  }

  private resolveEffectiveCapabilities(scopeId: string): Pick<EngineCapabilities, 'reasoningEffort' | 'serviceTier'> {
    const capabilities = resolveEngineCapabilities(this.host.providerCapabilities);
    const profile = resolveCodexProviderProfile(this.host.config, this.host.store.getActiveProviderProfile(scopeId));
    return {
      reasoningEffort: resolveCodexProfileReasoningEffortSupport(profile, capabilities.reasoningEffort),
      serviceTier: resolveCodexProfileServiceTierSupport(profile, capabilities.serviceTier),
    };
  }
}

function parseThreadsCommandArgs(args: string[]): { archived: boolean; searchTerm: string | null } {
  const first = (args[0] ?? '').trim().toLowerCase();
  if (first === 'archived') {
    const search = args.slice(1).join(' ').trim();
    return { archived: true, searchTerm: search || null };
  }
  if (first === 'active') {
    const search = args.slice(1).join(' ').trim();
    return { archived: false, searchTerm: search || null };
  }
  const search = args.join(' ').trim();
  return { archived: false, searchTerm: search || null };
}
