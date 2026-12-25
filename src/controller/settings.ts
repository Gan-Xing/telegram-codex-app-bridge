import type { AppConfig, CodexProviderProfileConfig } from '../config.js';
import {
  resolveCodexProfileReasoningEffortSupport,
  resolveCodexProfileServiceTierSupport,
  resolveCodexProviderProfile,
} from '../codex_profiles.js';
import { resolveEngineCapabilities, type EngineProvider } from '../engine/types.js';
import { t } from '../i18n.js';
import type { BridgeStore } from '../store/database.js';
import type { TelegramCallbackEvent, TelegramTextEvent } from '../telegram/gateway.js';
import type { AppLocale, ModelInfo, ServiceTierValue } from '../types.js';
import { normalizeAccessPreset, resolveAccessMode, type ResolvedAccessMode } from './access.js';
import {
  buildAccessSettingsKeyboard,
  buildSettingsHomeKeyboard,
  buildModeSettingsKeyboard,
  buildModelSettingsKeyboard,
  buildProviderSettingsKeyboard,
  clampEffortToModel,
  clampVariantToModel,
  formatAccessPresetLabel,
  formatAccessSettingsMessage,
  formatApprovalPolicyLabel,
  formatCollaborationModeLabel,
  formatEngineModeLabel,
  formatGeminiApprovalModeLabel,
  formatModelDisplayName,
  formatModeSettingsMessage,
  formatModelSettingsMessage,
  formatProviderProfileLabel,
  formatProviderSettingsMessage,
  formatServiceTierLabel,
  formatSettingsHomeMessage,
  formatSandboxModeLabel,
  formatTelegramScopeLabel,
  formatWhereMessage,
  normalizeRequestedEffort,
  normalizeRequestedModelVariant,
  normalizeRequestedServiceTier,
  resolveCurrentModel,
  resolveRequestedModel,
} from './presentation.js';
import type { ThreadPanelCoordinator } from './thread_panel.js';
import type { TelegramMessageService } from './telegram_message_service.js';
import type { ThreadSessionService } from './thread_session.js';
import type { TurnRegistry } from './bridge_runtime.js';
import { normalizeRequestedCollaborationMode, normalizeRequestedGeminiApprovalMode } from './utils.js';

interface SettingsHost {
  config: AppConfig;
  store: BridgeStore;
  app: Pick<EngineProvider, 'capabilities' | 'listModels' | 'readThread'>;
  messages: TelegramMessageService;
  threadPanels: Pick<ThreadPanelCoordinator, 'showThreadsPanel'>;
  sessions: Pick<ThreadSessionService, 'ensureThreadReady' | 'tryRevealThread'>;
  turns: TurnRegistry;
  localeForChat: (scopeId: string) => AppLocale;
  clearPendingUserInputsIfNeeded: (scopeId: string, locale?: AppLocale) => Promise<void>;
  answerCallback: (callbackQueryId: string, text: string) => Promise<void>;
}

export class SettingsCoordinator {
  constructor(private readonly host: SettingsHost) {}

  private get capabilities() {
    return resolveEngineCapabilities(this.host.app.capabilities);
  }

  private supportsGuidedPlan(): boolean {
    return this.capabilities.guidedPlan === 'full';
  }

  private supportsModeSettings(): boolean {
    return this.host.config.bridgeEngine === 'gemini' || this.supportsGuidedPlan();
  }

  private isGeminiEngine(): boolean {
    return this.host.config.bridgeEngine === 'gemini';
  }

  private supportsAccessSettings(): boolean {
    return this.capabilities.approvals !== 'none';
  }

  private supportsProviderSettings(): boolean {
    return this.host.config.bridgeEngine === 'codex' && this.host.config.codexProviderProfiles.length > 1;
  }

  private supportsReasoningEffort(scopeId: string): boolean {
    return resolveCodexProfileReasoningEffortSupport(
      this.getActiveCodexProfile(scopeId),
      this.capabilities.reasoningEffort,
    );
  }

  private supportsServiceTier(scopeId: string): boolean {
    return resolveCodexProfileServiceTierSupport(
      this.getActiveCodexProfile(scopeId),
      this.capabilities.serviceTier,
    );
  }

  resolveEffectiveAccess(scopeId: string, settings = this.host.store.getChatSettings(scopeId)): ResolvedAccessMode {
    return resolveAccessMode(this.host.config, settings);
  }

  shouldAllowInteractiveUserInput(scopeId: string, settings = this.host.store.getChatSettings(scopeId)): boolean {
    return (settings?.collaborationMode ?? null) === 'plan';
  }

  shouldRequirePlanConfirmation(scopeId: string, settings = this.host.store.getChatSettings(scopeId)): boolean {
    return (settings?.collaborationMode ?? null) === 'plan'
      && (settings?.confirmPlanBeforeExecute ?? true);
  }

  async handleProviderCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    if (!this.supportsProviderSettings()) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'command_not_supported', { name: 'provider' }));
      return;
    }
    const scopeId = event.scopeId;
    if (args.length === 0) {
      await this.showProviderSettingsPanel(scopeId, undefined, locale);
      return;
    }
    const requested = args.join(' ').trim();
    const profile = this.resolveRequestedProviderProfile(requested);
    if (!profile) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'provider_unknown', { value: requested }));
      await this.showProviderSettingsPanel(scopeId, undefined, locale);
      return;
    }
    const result = await this.applyProviderProfile(scopeId, profile.id, locale);
    await this.host.messages.sendMessage(scopeId, result.message);
  }

  async handleModeCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    if (!this.supportsModeSettings()) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'command_not_supported', { name: 'mode' }));
      return;
    }
    const scopeId = event.scopeId;
    if (args.length === 0) {
      await this.showModeSettingsPanel(scopeId, undefined, locale);
      return;
    }
    const normalized = args.join(' ').trim().toLowerCase();
    if (this.isGeminiEngine()) {
      const nextMode = normalizeRequestedGeminiApprovalMode(normalized);
      if (!nextMode && normalized !== 'default') {
        await this.showModeSettingsPanel(scopeId, undefined, locale);
        return;
      }
      this.host.store.setChatGeminiApprovalMode(scopeId, nextMode);
      await this.host.messages.sendMessage(scopeId, [
        t(locale, 'callback_mode', {
          value: formatGeminiApprovalModeLabel(locale, nextMode),
        }),
        t(locale, 'line_scope', { value: formatTelegramScopeLabel(locale, scopeId) }),
      ].join('\n'));
      return;
    }
    const nextMode = normalizeRequestedCollaborationMode(normalized);
    if (!nextMode && normalized !== 'default' && normalized !== 'plan') {
      await this.showModeSettingsPanel(scopeId, undefined, locale);
      return;
    }
    if (this.host.turns.findByScope(scopeId)) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'wait_current_turn'));
      return;
    }
    const clearedPlanSessions = await this.applyCollaborationMode(scopeId, nextMode, locale);
    const lines = [
      t(locale, 'callback_mode', {
        value: formatCollaborationModeLabel(locale, nextMode),
      }),
      t(locale, 'line_scope', { value: formatTelegramScopeLabel(locale, scopeId) }),
    ];
    if (clearedPlanSessions > 0) {
      lines.push(t(locale, 'mode_pending_plans_cleared', { value: clearedPlanSessions }));
    }
    await this.host.messages.sendMessage(scopeId, lines.join('\n'));
  }

  async handlePlanAliasCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    if (!this.supportsGuidedPlan()) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'command_not_supported', { name: 'plan' }));
      return;
    }
    const normalized = args.join(' ').trim().toLowerCase();
    if (this.host.turns.findByScope(event.scopeId)) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'wait_current_turn'));
      return;
    }
    if (!normalized || normalized === 'on' || normalized === 'enable' || normalized === 'enabled') {
      await this.applyCollaborationMode(event.scopeId, 'plan', locale);
      await this.host.messages.sendMessage(event.scopeId, [
        t(locale, 'callback_mode', {
          value: formatCollaborationModeLabel(locale, 'plan'),
        }),
        t(locale, 'line_scope', { value: formatTelegramScopeLabel(locale, event.scopeId) }),
      ].join('\n'));
      return;
    }
    if (normalized === 'off' || normalized === 'disable' || normalized === 'disabled' || normalized === 'default') {
      const clearedPlanSessions = await this.applyCollaborationMode(event.scopeId, null, locale);
      const lines = [
        t(locale, 'callback_mode', {
          value: formatCollaborationModeLabel(locale, null),
        }),
        t(locale, 'line_scope', { value: formatTelegramScopeLabel(locale, event.scopeId) }),
      ];
      if (clearedPlanSessions > 0) {
        lines.push(t(locale, 'mode_pending_plans_cleared', { value: clearedPlanSessions }));
      }
      await this.host.messages.sendMessage(event.scopeId, lines.join('\n'));
      return;
    }
    await this.showModeSettingsPanel(event.scopeId, undefined, locale);
  }

  async handleModelCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    const scopeId = event.scopeId;
    if (args.length === 0) {
      await this.showModelSettingsPanel(scopeId, undefined, locale);
      return;
    }
    if (this.host.turns.findByScope(scopeId)) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'model_change_blocked'));
      return;
    }
    const settings = this.host.store.getChatSettings(scopeId);
    const raw = args.join(' ').trim();
    const models = await this.host.app.listModels(scopeId);
    if (raw === '' || raw.toLowerCase() === 'default' || raw.toLowerCase() === 'reset') {
      const defaultModel = resolveCurrentModel(models, null);
      const nextEffort = clampEffortToModel(defaultModel, settings?.reasoningEffort ?? null);
      const nextVariant = clampVariantToModel(defaultModel, settings?.modelVariant ?? null, nextEffort.effort);
      this.host.store.setChatSettings(scopeId, null, nextEffort.effort, undefined, nextVariant.variant);
      this.resetUnsupportedTier(scopeId, defaultModel);
      const lines = [
        t(locale, 'model_reset'),
        t(locale, 'status_configured_effort', { value: nextEffort.effort ?? t(locale, 'server_default') }),
        nextVariant.variant !== null || nextVariant.adjustedFrom !== null
          ? t(locale, 'status_configured_variant', { value: nextVariant.variant ?? t(locale, 'server_default') })
          : null,
        t(locale, 'applies_next_turn'),
        t(locale, 'tip_use_models'),
      ];
      if (nextEffort.adjustedFrom) {
        lines.splice(1, 0, t(locale, 'effort_adjusted_default_model', { effort: nextEffort.adjustedFrom }));
      }
      await this.host.messages.sendMessage(scopeId, lines.filter(Boolean).join('\n'));
      return;
    }
    const selected = resolveRequestedModel(models, raw);
    if (!selected) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'unknown_model', { model: raw }));
      return;
    }
    const nextEffort = clampEffortToModel(selected, settings?.reasoningEffort ?? null);
    const nextVariant = clampVariantToModel(selected, settings?.modelVariant ?? null, nextEffort.effort);
    this.host.store.setChatSettings(scopeId, selected.model, nextEffort.effort, undefined, nextVariant.variant);
    this.resetUnsupportedTier(scopeId, selected);
    const lines = [
      t(locale, 'model_configured', { model: formatModelDisplayName(selected.model) ?? selected.model }),
      t(locale, 'status_configured_effort', { value: nextEffort.effort ?? t(locale, 'server_default') }),
      nextVariant.variant !== null || nextVariant.adjustedFrom !== null
        ? t(locale, 'status_configured_variant', { value: nextVariant.variant ?? t(locale, 'server_default') })
        : null,
      t(locale, 'applies_next_turn'),
      t(locale, 'tip_use_models'),
    ];
    if (nextEffort.adjustedFrom) {
      lines.splice(1, 0, t(locale, 'effort_adjusted_model', {
        effort: nextEffort.adjustedFrom,
        model: formatModelDisplayName(selected.model) ?? selected.model,
      }));
    }
    await this.host.messages.sendMessage(scopeId, lines.filter(Boolean).join('\n'));
  }

  async handleEffortCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    if (!this.supportsReasoningEffort(event.scopeId)) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'command_not_supported', { name: 'effort' }));
      return;
    }
    const scopeId = event.scopeId;
    if (args.length === 0) {
      await this.showModelSettingsPanel(scopeId, undefined, locale);
      return;
    }
    if (this.host.turns.findByScope(scopeId)) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'effort_change_blocked'));
      return;
    }
    const settings = this.host.store.getChatSettings(scopeId);
    const models = await this.host.app.listModels(scopeId);
    const currentModel = resolveCurrentModel(models, settings?.model ?? null);
    const raw = args.join(' ').trim().toLowerCase();
    if (raw === 'default' || raw === 'reset') {
      this.host.store.setChatSettings(scopeId, settings?.model ?? null, null);
      await this.host.messages.sendMessage(scopeId, [
        t(locale, 'effort_reset'),
        t(locale, 'applies_next_turn'),
        t(locale, 'tip_use_models'),
      ].join('\n'));
      return;
    }
    const effort = normalizeRequestedEffort(raw, currentModel?.supportedReasoningEfforts);
    if (!effort) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'usage_effort'));
      return;
    }
    if (currentModel && !currentModel.supportedReasoningEfforts.includes(effort)) {
      await this.host.messages.sendMessage(
        scopeId,
        t(locale, 'model_does_not_support_effort', {
          model: formatModelDisplayName(currentModel.model) ?? currentModel.model,
          effort,
          supported: currentModel.supportedReasoningEfforts.join(', '),
        }),
      );
      return;
    }
    const nextVariant = clampVariantToModel(currentModel, effort, effort);
    this.host.store.setChatSettings(scopeId, settings?.model ?? null, effort, undefined, nextVariant.variant);
    await this.host.messages.sendMessage(scopeId, [
      t(locale, 'effort_configured', { effort }),
      nextVariant.variant !== null
        ? t(locale, 'status_configured_variant', { value: nextVariant.variant })
        : null,
      t(locale, 'applies_next_turn'),
      t(locale, 'tip_use_models'),
    ].filter(Boolean).join('\n'));
  }

  async handleTierCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    if (!this.supportsServiceTier(event.scopeId)) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'command_not_supported', { name: 'tier' }));
      return;
    }
    const scopeId = event.scopeId;
    if (args.length === 0) {
      await this.showModelSettingsPanel(scopeId, undefined, locale);
      return;
    }
    if (this.host.turns.findByScope(scopeId)) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'tier_change_blocked'));
      return;
    }
    const nextTier = normalizeRequestedServiceTier(args.join(' '));
    if (nextTier === undefined) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'usage_tier'));
      return;
    }
    await this.applyServiceTier(scopeId, nextTier, locale);
  }

  async handleFastCommand(event: TelegramTextEvent, locale: AppLocale, args: string[]): Promise<void> {
    if (!this.supportsServiceTier(event.scopeId)) {
      await this.host.messages.sendMessage(event.scopeId, t(locale, 'command_not_supported', { name: 'fast' }));
      return;
    }
    const scopeId = event.scopeId;
    if (this.host.turns.findByScope(scopeId)) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'tier_change_blocked'));
      return;
    }
    const normalized = args.join(' ').trim().toLowerCase();
    const nextTier = !normalized ? 'fast' : normalizeRequestedServiceTier(normalized);
    if (nextTier === undefined) {
      await this.showModelSettingsPanel(scopeId, undefined, locale);
      return;
    }
    await this.applyServiceTier(scopeId, nextTier === null && !normalized ? 'fast' : nextTier, locale);
  }

  async handleSettingsCallback(
    event: TelegramCallbackEvent,
    kind: 'model' | 'effort' | 'variant' | 'tier' | 'mode' | 'access',
    rawValue: string,
    locale: AppLocale,
  ): Promise<void> {
    const scopeId = event.scopeId;
    if ((kind === 'model' || kind === 'effort' || kind === 'variant' || kind === 'tier') && this.host.turns.findByScope(scopeId)) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'wait_current_turn'));
      return;
    }
    if (kind === 'access') {
      if (!this.supportsAccessSettings()) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
        return;
      }
      await this.handleAccessSettingsCallback(event, rawValue, locale);
      return;
    }
    if (kind === 'mode') {
      if (!this.supportsModeSettings()) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
        return;
      }
      await this.handleModeSettingsCallback(event, rawValue, locale);
      return;
    }
    if (kind === 'effort' && !this.supportsReasoningEffort(scopeId)) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
      return;
    }
    if (kind === 'tier' && !this.supportsServiceTier(scopeId)) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
      return;
    }
    const models = await this.host.app.listModels(scopeId);
    const settings = this.host.store.getChatSettings(scopeId);
    const value = kind === 'model' ? decodeURIComponent(rawValue) : rawValue;
    if (kind === 'model') {
      if (value === 'default') {
        const defaultModel = resolveCurrentModel(models, null);
        const nextEffort = clampEffortToModel(defaultModel, settings?.reasoningEffort ?? null);
        const nextVariant = clampVariantToModel(defaultModel, settings?.modelVariant ?? null, nextEffort.effort);
        this.host.store.setChatSettings(scopeId, null, nextEffort.effort, undefined, nextVariant.variant);
        this.resetUnsupportedTier(scopeId, defaultModel);
        await this.refreshModelSettingsPanel(scopeId, event.messageId, locale, models);
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'using_server_default_model'));
        return;
      }
      const selected = resolveRequestedModel(models, value);
      if (!selected) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'model_no_longer_available'));
        return;
      }
      const nextEffort = clampEffortToModel(selected, settings?.reasoningEffort ?? null);
      const nextVariant = clampVariantToModel(selected, settings?.modelVariant ?? null, nextEffort.effort);
      this.host.store.setChatSettings(scopeId, selected.model, nextEffort.effort, undefined, nextVariant.variant);
      this.resetUnsupportedTier(scopeId, selected);
      await this.refreshModelSettingsPanel(scopeId, event.messageId, locale, models);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'callback_model', {
        model: formatModelDisplayName(selected.model) ?? selected.model,
      }));
      return;
    }
    if (kind === 'tier') {
      const nextTier = normalizeRequestedServiceTier(value);
      if (nextTier === undefined) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
        return;
      }
      const model = resolveCurrentModel(models, settings?.model ?? null);
      if (nextTier && model?.supportedServiceTiers && !model.supportedServiceTiers.includes(nextTier)) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'tier_not_supported_by_model'));
        return;
      }
      this.host.store.setChatServiceTier(scopeId, nextTier);
      await this.refreshModelSettingsPanel(scopeId, event.messageId, locale, models);
      await this.host.answerCallback(event.callbackQueryId, nextTier === null
        ? t(locale, 'using_default_service_tier')
        : t(locale, 'callback_service_tier', { value: formatServiceTierLabel(locale, nextTier) }));
      return;
    }
    if (kind === 'variant') {
      const currentModel = resolveCurrentModel(models, settings?.model ?? null);
      if (!currentModel || (currentModel.supportedVariants ?? []).length === 0) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'variant_not_supported_by_model'));
        return;
      }
      if (value === 'default') {
        const nextEffort = currentModel.supportedVariants?.length ? null : settings?.reasoningEffort ?? null;
        this.host.store.setChatSettings(scopeId, settings?.model ?? null, nextEffort, undefined, null);
        await this.refreshModelSettingsPanel(scopeId, event.messageId, locale, models);
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'using_default_variant'));
        return;
      }
      const variant = normalizeRequestedModelVariant(decodeURIComponent(value));
      if (!variant || !(currentModel.supportedVariants ?? []).includes(variant)) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'variant_no_longer_available'));
        return;
      }
      const mappedEffort = currentModel.variantReasoningEfforts?.[variant] ?? null;
      this.host.store.setChatSettings(scopeId, settings?.model ?? null, mappedEffort, undefined, variant);
      await this.refreshModelSettingsPanel(scopeId, event.messageId, locale, models);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'callback_variant', { value: variant }));
      return;
    }
    if (value === 'default') {
      this.host.store.setChatSettings(scopeId, settings?.model ?? null, null);
      await this.refreshModelSettingsPanel(scopeId, event.messageId, locale, models);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'using_default_effort'));
      return;
    }
    const currentModel = resolveCurrentModel(models, settings?.model ?? null);
    const effort = normalizeRequestedEffort(value, currentModel?.supportedReasoningEfforts);
    if (!effort) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'unknown_effort'));
      return;
    }
    if (currentModel && !currentModel.supportedReasoningEfforts.includes(effort)) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'effort_not_supported_by_model'));
      return;
    }
    const nextVariant = clampVariantToModel(currentModel, effort, effort);
    this.host.store.setChatSettings(scopeId, settings?.model ?? null, effort, undefined, nextVariant.variant);
    await this.refreshModelSettingsPanel(scopeId, event.messageId, locale, models);
    await this.host.answerCallback(event.callbackQueryId, t(locale, 'callback_effort', { effort }));
  }

  async handleGuidedPlanSettingsCallback(
    event: TelegramCallbackEvent,
    kind: 'plan-gate' | 'queue' | 'history',
    rawValue: 'on' | 'off',
    locale: AppLocale,
  ): Promise<void> {
    const enabled = rawValue === 'on';
    this.host.store.setChatGuidedPlanPreferences(event.scopeId, kind === 'plan-gate'
      ? { confirmPlanBeforeExecute: enabled }
      : kind === 'queue'
        ? { autoQueueMessages: enabled }
        : { persistPlanHistory: enabled });
    await this.showSettingsHomePanel(event.scopeId, event.messageId, locale);
    await this.host.answerCallback(
      event.callbackQueryId,
      t(
        locale,
        kind === 'plan-gate'
          ? 'settings_plan_gate_updated'
          : kind === 'queue'
            ? 'settings_auto_queue_updated'
            : 'settings_plan_history_updated',
        { value: t(locale, enabled ? 'yes' : 'no') },
      ),
    );
  }

  async handleNavigationCallback(
    event: TelegramCallbackEvent,
    target: 'models' | 'provider' | 'mode' | 'threads' | 'reveal' | 'permissions',
    locale: AppLocale,
  ): Promise<void> {
    const scopeId = event.scopeId;
    if (target === 'models') {
      await this.showModelSettingsPanel(scopeId, event.messageId, locale);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'opened_model_settings'));
      return;
    }
    if (target === 'provider') {
      if (!this.supportsProviderSettings()) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
        return;
      }
      await this.showProviderSettingsPanel(scopeId, event.messageId, locale);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'opened_provider_settings'));
      return;
    }
    if (target === 'mode') {
      if (!this.supportsModeSettings()) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
        return;
      }
      await this.showModeSettingsPanel(scopeId, event.messageId, locale);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'opened_mode_settings'));
      return;
    }
    if (target === 'permissions') {
      if (!this.supportsAccessSettings()) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
        return;
      }
      await this.showAccessSettingsPanel(scopeId, event.messageId, locale);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'opened_access_settings'));
      return;
    }
    if (target === 'threads') {
      if (!this.capabilities.threads) {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
        return;
      }
      await this.host.threadPanels.showThreadsPanel(scopeId, event.messageId, undefined, locale);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'opened_thread_list'));
      return;
    }
    if (!this.capabilities.reveal) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
      return;
    }
    const binding = this.host.store.getBinding(scopeId);
    if (!binding) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'no_thread_bound_callback'));
      return;
    }
    const readyBinding = await this.host.sessions.ensureThreadReady(scopeId, binding);
    const revealError = await this.host.sessions.tryRevealThread(scopeId, readyBinding.threadId, 'reveal');
    await this.host.answerCallback(
      event.callbackQueryId,
      revealError ? t(locale, 'reveal_failed', { error: revealError }) : t(locale, 'opened_in_codex_short'),
    );
  }

  async showWherePanel(scopeId: string, messageId?: number, locale = this.host.localeForChat(scopeId)): Promise<void> {
    const binding = this.host.store.getBinding(scopeId);
    const settings = this.host.store.getChatSettings(scopeId);
    const access = this.resolveEffectiveAccess(scopeId, settings);
    const activeProfile = this.getActiveProviderProfile(scopeId);
    const activeProfileLabel = this.supportsProviderSettings() ? formatProviderProfileLabel(activeProfile) : null;
    const showEffort = this.supportsReasoningEffort(scopeId);
    const showServiceTier = this.supportsServiceTier(scopeId);
    const showMode = this.supportsModeSettings();
    const showAccess = this.supportsAccessSettings();
    if (!binding) {
      const text = [
        activeProfileLabel ? t(locale, 'where_active_profile', { value: activeProfileLabel }) : null,
        t(locale, 'where_no_thread_bound'),
        t(locale, 'where_configured_model', { value: formatModelDisplayName(settings?.model) ?? t(locale, 'server_default') }),
        showEffort ? t(locale, 'where_configured_effort', { value: settings?.reasoningEffort ?? t(locale, 'server_default') }) : null,
        showServiceTier ? t(locale, 'where_configured_service_tier', { value: formatServiceTierLabel(locale, settings?.serviceTier ?? null) }) : null,
        showMode ? t(locale, 'where_mode', { value: formatEngineModeLabel(locale, this.host.config.bridgeEngine, settings) }) : null,
        showAccess ? t(locale, 'where_access_preset', { value: formatAccessPresetLabel(locale, access.preset) }) : null,
        showAccess ? t(locale, 'where_approval_policy', { value: formatApprovalPolicyLabel(locale, access.approvalPolicy) }) : null,
        showAccess ? t(locale, 'where_sandbox_mode', { value: formatSandboxModeLabel(locale, access.sandboxMode) }) : null,
        t(locale, 'where_send_message_or_new'),
      ].filter(Boolean).join('\n');
      const keyboard = whereKeyboard(locale, {
        hasBinding: false,
        showProvider: this.supportsProviderSettings(),
        showMode,
        showAccess,
        showThreads: this.capabilities.threads,
        showReveal: false,
      });
      if (messageId !== undefined) {
        await this.host.messages.editMessage(scopeId, messageId, text, keyboard);
        return;
      }
      await this.host.messages.sendMessage(scopeId, text, keyboard);
      return;
    }
    const readyBinding = await this.host.sessions.ensureThreadReady(scopeId, binding);
    const thread = await this.host.app.readThread(readyBinding.threadId, false, scopeId);
    if (!thread) {
      const text = t(locale, 'where_thread_unavailable', { threadId: readyBinding.threadId });
      const keyboard = whereKeyboard(locale, {
        hasBinding: false,
        showProvider: this.supportsProviderSettings(),
        showMode,
        showAccess,
        showThreads: this.capabilities.threads,
        showReveal: false,
      });
      if (messageId !== undefined) {
        await this.host.messages.editMessage(scopeId, messageId, text, keyboard);
        return;
      }
      await this.host.messages.sendMessage(scopeId, text, keyboard);
      return;
    }
    const threadWithDisplayName = {
      ...thread,
      name: this.host.store.getThreadNameOverride(scopeId, thread.threadId) ?? thread.name,
    };
    const text = formatWhereMessage(locale, this.host.config.bridgeEngine, threadWithDisplayName, settings, this.host.config.defaultCwd, access, {
      activeProfileLabel,
      showEffort,
      showServiceTier,
      showMode,
      showAccess,
    });
    const keyboard = whereKeyboard(locale, {
      hasBinding: true,
      showProvider: this.supportsProviderSettings(),
      showMode,
      showAccess,
      showThreads: this.capabilities.threads,
      showReveal: this.capabilities.reveal,
    });
    if (messageId !== undefined) {
      await this.host.messages.editMessage(scopeId, messageId, text, keyboard);
      return;
    }
    await this.host.messages.sendMessage(scopeId, text, keyboard);
  }

  async showModelSettingsPanel(scopeId: string, messageId?: number, locale = this.host.localeForChat(scopeId)): Promise<void> {
    const models = await this.host.app.listModels(scopeId);
    const settings = this.host.store.getChatSettings(scopeId);
    const text = formatModelSettingsMessage(locale, models, settings, {
      showEffort: this.supportsReasoningEffort(scopeId),
      showServiceTier: this.supportsServiceTier(scopeId),
    });
    const keyboard = buildModelSettingsKeyboard(locale, models, settings, {
      showEffort: this.supportsReasoningEffort(scopeId),
      showServiceTier: this.supportsServiceTier(scopeId),
    });
    if (messageId !== undefined) {
      await this.host.messages.editHtmlMessage(scopeId, messageId, text, keyboard);
      return;
    }
    await this.host.messages.sendHtmlMessage(scopeId, text, keyboard);
  }

  async showProviderSettingsPanel(scopeId: string, messageId?: number, locale = this.host.localeForChat(scopeId)): Promise<void> {
    if (!this.supportsProviderSettings()) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'command_not_supported', { name: 'provider' }));
      return;
    }
    const activeProfile = this.getActiveProviderProfile(scopeId);
    const binding = this.host.store.getBinding(scopeId);
    const text = formatProviderSettingsMessage(
      locale,
      scopeId,
      activeProfile,
      binding?.threadId ?? null,
    );
    const keyboard = buildProviderSettingsKeyboard(
      locale,
      this.host.config.codexProviderProfiles,
      activeProfile.id,
    );
    if (messageId !== undefined) {
      await this.host.messages.editHtmlMessage(scopeId, messageId, text, keyboard);
      return;
    }
    await this.host.messages.sendHtmlMessage(scopeId, text, keyboard);
  }

  async showModeSettingsPanel(scopeId: string, messageId?: number, locale = this.host.localeForChat(scopeId)): Promise<void> {
    if (!this.supportsModeSettings()) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'command_not_supported', { name: 'mode' }));
      return;
    }
    const settings = this.host.store.getChatSettings(scopeId);
    const text = formatModeSettingsMessage(locale, this.host.config.bridgeEngine, scopeId, settings);
    const keyboard = buildModeSettingsKeyboard(locale, this.host.config.bridgeEngine, settings);
    if (messageId !== undefined) {
      await this.host.messages.editHtmlMessage(scopeId, messageId, text, keyboard);
      return;
    }
    await this.host.messages.sendHtmlMessage(scopeId, text, keyboard);
  }

  async showAccessSettingsPanel(scopeId: string, messageId?: number, locale = this.host.localeForChat(scopeId)): Promise<void> {
    if (!this.supportsAccessSettings()) {
      await this.host.messages.sendMessage(scopeId, t(locale, 'command_not_supported', { name: 'permissions' }));
      return;
    }
    const access = this.resolveEffectiveAccess(scopeId);
    const text = formatAccessSettingsMessage(locale, access);
    const keyboard = buildAccessSettingsKeyboard(locale, access);
    if (messageId !== undefined) {
      await this.host.messages.editHtmlMessage(scopeId, messageId, text, keyboard);
      return;
    }
    await this.host.messages.sendHtmlMessage(scopeId, text, keyboard);
  }

  async showSettingsHomePanel(scopeId: string, messageId?: number, locale = this.host.localeForChat(scopeId)): Promise<void> {
    const binding = this.host.store.getBinding(scopeId);
    const settings = this.host.store.getChatSettings(scopeId);
    const access = this.resolveEffectiveAccess(scopeId, settings);
    const text = formatSettingsHomeMessage(locale, {
      scopeId,
      engine: this.host.config.bridgeEngine,
      instanceId: this.host.config.bridgeInstanceId,
      activeProfileLabel: this.supportsProviderSettings() ? formatProviderProfileLabel(this.getActiveProviderProfile(scopeId)) : null,
      threadId: binding?.threadId ?? null,
      cwd: binding?.cwd ?? this.host.config.defaultCwd,
      settings,
      access,
      queueDepth: this.host.store.countQueuedTurnInputs(scopeId),
      activeTurnId: this.host.turns.findByScope(scopeId)?.turnId ?? null,
    }, {
      showEffort: this.supportsReasoningEffort(scopeId),
      showServiceTier: this.supportsServiceTier(scopeId),
      showMode: this.supportsModeSettings(),
      showAccess: this.supportsAccessSettings(),
      showPlanControls: this.supportsGuidedPlan(),
    });
    const keyboard = buildSettingsHomeKeyboard(locale, settings, {
      showProvider: this.supportsProviderSettings(),
      showMode: this.supportsModeSettings(),
      showAccess: this.supportsAccessSettings(),
      showPlanControls: this.supportsGuidedPlan(),
    });
    if (messageId !== undefined) {
      await this.host.messages.editHtmlMessage(scopeId, messageId, text, keyboard);
      return;
    }
    await this.host.messages.sendHtmlMessage(scopeId, text, keyboard);
  }

  private async handleAccessSettingsCallback(event: TelegramCallbackEvent, rawValue: string, locale: AppLocale): Promise<void> {
    const nextPreset = normalizeAccessPreset(rawValue);
    if (!nextPreset) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
      return;
    }
    this.host.store.setChatAccessPreset(event.scopeId, nextPreset);
    await this.refreshAccessSettingsPanel(event.scopeId, event.messageId, locale);
    await this.host.answerCallback(event.callbackQueryId, t(locale, 'callback_access', {
      value: formatAccessPresetLabel(locale, nextPreset),
    }));
  }

  private async handleModeSettingsCallback(event: TelegramCallbackEvent, rawValue: string, locale: AppLocale): Promise<void> {
    if (this.isGeminiEngine()) {
      const nextMode = normalizeRequestedGeminiApprovalMode(rawValue);
      if (!nextMode && rawValue !== 'default') {
        await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
        return;
      }
      this.host.store.setChatGeminiApprovalMode(event.scopeId, nextMode);
      await this.refreshModeSettingsPanel(event.scopeId, event.messageId, locale);
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'callback_mode', {
        value: formatGeminiApprovalModeLabel(locale, nextMode),
      }));
      return;
    }
    const nextMode = normalizeRequestedCollaborationMode(rawValue);
    if (!nextMode && rawValue !== 'default') {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
      return;
    }
    if (this.host.turns.findByScope(event.scopeId)) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'wait_current_turn'));
      return;
    }
    await this.applyCollaborationMode(event.scopeId, nextMode, locale);
    await this.refreshModeSettingsPanel(event.scopeId, event.messageId, locale);
    await this.host.answerCallback(event.callbackQueryId, t(locale, 'callback_mode', {
      value: formatCollaborationModeLabel(locale, nextMode),
    }));
  }

  async handleProviderSettingsCallback(event: TelegramCallbackEvent, rawValue: string, locale: AppLocale): Promise<void> {
    if (!this.supportsProviderSettings()) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
      return;
    }
    const providerId = decodeURIComponent(rawValue);
    const profile = this.resolveRequestedProviderProfile(providerId);
    if (!profile) {
      await this.host.answerCallback(event.callbackQueryId, t(locale, 'unsupported_action'));
      return;
    }
    const result = await this.applyProviderProfile(event.scopeId, profile.id, locale);
    await this.refreshProviderSettingsPanel(event.scopeId, event.messageId, locale);
    await this.host.answerCallback(event.callbackQueryId, result.callbackText);
  }

  private resetUnsupportedTier(scopeId: string, model: ModelInfo | null): void {
    const current = this.host.store.getChatSettings(scopeId)?.serviceTier;
    if (current && model?.supportedServiceTiers && !model.supportedServiceTiers.includes(current)) {
      this.host.store.setChatServiceTier(scopeId, null);
    }
  }

  private async applyServiceTier(scopeId: string, serviceTier: ServiceTierValue | null, locale: AppLocale): Promise<void> {
    if (serviceTier) {
      const models = await this.host.app.listModels(scopeId);
      const model = resolveCurrentModel(models, this.host.store.getChatSettings(scopeId)?.model ?? null);
      if (model?.supportedServiceTiers && !model.supportedServiceTiers.includes(serviceTier)) {
        await this.host.messages.sendMessage(scopeId, t(locale, 'tier_not_supported_by_model'));
        return;
      }
    }
    this.host.store.setChatServiceTier(scopeId, serviceTier);
    await this.host.messages.sendMessage(scopeId, [
      serviceTier === null
        ? t(locale, 'service_tier_reset')
        : t(locale, 'service_tier_configured', { value: formatServiceTierLabel(locale, serviceTier) }),
      t(locale, 'applies_next_turn'),
      t(locale, 'tip_use_models'),
    ].join('\n'));
  }

  private async refreshModelSettingsPanel(scopeId: string, messageId: number, locale: AppLocale, models?: ModelInfo[]): Promise<void> {
    const resolvedModels = models ?? await this.host.app.listModels(scopeId);
    const settings = this.host.store.getChatSettings(scopeId);
    await this.host.messages.editHtmlMessage(
      scopeId,
      messageId,
      formatModelSettingsMessage(locale, resolvedModels, settings, {
        showEffort: this.supportsReasoningEffort(scopeId),
        showServiceTier: this.supportsServiceTier(scopeId),
      }),
      buildModelSettingsKeyboard(locale, resolvedModels, settings, {
        showEffort: this.supportsReasoningEffort(scopeId),
        showServiceTier: this.supportsServiceTier(scopeId),
      }),
    );
  }

  private async refreshProviderSettingsPanel(scopeId: string, messageId: number, locale: AppLocale): Promise<void> {
    const activeProfile = this.getActiveProviderProfile(scopeId);
    const binding = this.host.store.getBinding(scopeId);
    await this.host.messages.editHtmlMessage(
      scopeId,
      messageId,
      formatProviderSettingsMessage(locale, scopeId, activeProfile, binding?.threadId ?? null),
      buildProviderSettingsKeyboard(locale, this.host.config.codexProviderProfiles, activeProfile.id),
    );
  }

  private async refreshModeSettingsPanel(scopeId: string, messageId: number, locale: AppLocale): Promise<void> {
    const settings = this.host.store.getChatSettings(scopeId);
    await this.host.messages.editHtmlMessage(
      scopeId,
      messageId,
      formatModeSettingsMessage(locale, this.host.config.bridgeEngine, scopeId, settings),
      buildModeSettingsKeyboard(locale, this.host.config.bridgeEngine, settings),
    );
  }

  private async applyCollaborationMode(scopeId: string, nextMode: 'default' | 'plan' | null, locale: AppLocale): Promise<number> {
    const normalizedMode = nextMode === 'plan' ? 'plan' : null;
    this.host.store.setChatCollaborationMode(scopeId, normalizedMode);
    if (normalizedMode === 'plan') {
      return 0;
    }
    const clearedPlanSessions = this.host.store.cancelOpenPlanSessions(scopeId, [
      'drafting_plan',
      'awaiting_plan_confirmation',
      'recovery_required',
    ]);
    await this.host.clearPendingUserInputsIfNeeded(scopeId, locale);
    return clearedPlanSessions;
  }

  private async applyProviderProfile(
    scopeId: string,
    providerProfileId: string,
    locale: AppLocale,
  ): Promise<{ message: string; callbackText: string }> {
    const currentProfile = this.getActiveProviderProfile(scopeId);
    if (currentProfile.id === providerProfileId) {
      const label = formatProviderProfileLabel(currentProfile);
      return {
        message: [
          t(locale, 'provider_already_selected', { value: label }),
          t(locale, 'line_scope', { value: formatTelegramScopeLabel(locale, scopeId) }),
        ].join('\n'),
        callbackText: t(locale, 'provider_already_selected', { value: label }),
      };
    }
    if (this.host.turns.findByScope(scopeId)) {
      const text = t(locale, 'provider_change_blocked_active_turn');
      return { message: text, callbackText: text };
    }
    const blockers = this.collectProviderSwitchBlockers(scopeId, locale);
    if (blockers.length > 0) {
      const text = [t(locale, 'provider_change_blocked_busy'), ...blockers.map((entry) => `- ${entry}`)].join('\n');
      return {
        message: text,
        callbackText: t(locale, 'provider_change_blocked_busy'),
      };
    }

    const previousLocale = this.host.store.getChatSettings(scopeId)?.locale ?? locale;
    this.host.store.setActiveProviderProfile(scopeId, providerProfileId);
    if (!this.host.store.getChatSettings(scopeId)?.locale) {
      this.host.store.setChatLocale(scopeId, previousLocale);
    }

    const nextProfile = this.getActiveProviderProfile(scopeId);
    const nextBinding = this.host.store.getBinding(scopeId);
    const lines = [
      t(locale, 'provider_switched', { value: formatProviderProfileLabel(nextProfile) }),
      t(locale, 'line_scope', { value: formatTelegramScopeLabel(locale, scopeId) }),
      nextBinding
        ? t(locale, 'provider_existing_thread', { value: nextBinding.threadId })
        : t(locale, 'provider_next_turn_new_thread'),
    ];
    return {
      message: lines.join('\n'),
      callbackText: t(locale, 'callback_provider', { value: nextProfile.displayName }),
    };
  }

  private collectProviderSwitchBlockers(scopeId: string, locale: AppLocale): string[] {
    const blockers: string[] = [];
    if (this.host.store.countQueuedTurnInputs(scopeId) > 0) {
      blockers.push(t(locale, 'provider_blocker_queue'));
    }
    if (this.host.store.countPendingAttachmentBatches(scopeId) > 0) {
      blockers.push(t(locale, 'provider_blocker_attachments'));
    }
    if (this.host.store.listPendingApprovals(scopeId).length > 0) {
      blockers.push(t(locale, 'provider_blocker_approvals'));
    }
    if (this.host.store.getPendingUserInputForChat(scopeId)) {
      blockers.push(t(locale, 'provider_blocker_inputs'));
    }
    if (this.host.store.listOpenPlanSessions(scopeId).length > 0) {
      blockers.push(t(locale, 'provider_blocker_plans'));
    }
    return blockers;
  }

  private resolveRequestedProviderProfile(requested: string) {
    const normalized = requested.trim().toLowerCase();
    if (normalized === 'default' || normalized === 'auto') {
      return this.host.config.codexProviderProfiles.find(
        (profile) => profile.id === this.host.config.codexDefaultProviderProfileId,
      ) ?? this.host.config.codexProviderProfiles[0] ?? null;
    }
    return this.host.config.codexProviderProfiles.find((profile) => {
      const candidates = [
        profile.id,
        profile.displayName,
        profile.providerLabel ?? '',
      ].map((value) => value.trim().toLowerCase()).filter(Boolean);
      return candidates.includes(normalized);
    }) ?? null;
  }

  private getActiveProviderProfile(scopeId: string): CodexProviderProfileConfig {
    return this.getActiveCodexProfile(scopeId)
      ?? this.host.config.codexProviderProfiles[0]!;
  }

  private getActiveCodexProfile(scopeId: string): CodexProviderProfileConfig | null {
    return resolveCodexProviderProfile(this.host.config, this.host.store.getActiveProviderProfile(scopeId));
  }

  private async refreshAccessSettingsPanel(scopeId: string, messageId: number, locale: AppLocale): Promise<void> {
    const access = this.resolveEffectiveAccess(scopeId);
    await this.host.messages.editHtmlMessage(
      scopeId,
      messageId,
      formatAccessSettingsMessage(locale, access),
      buildAccessSettingsKeyboard(locale, access),
    );
  }
}

function whereKeyboard(
  locale: AppLocale,
  options: {
    hasBinding: boolean;
    showProvider: boolean;
    showMode: boolean;
    showAccess: boolean;
    showThreads: boolean;
    showReveal: boolean;
  },
): Array<Array<{ text: string; callback_data: string }>> {
  const firstRow = [
    ...(options.showProvider ? [{ text: t(locale, 'button_provider'), callback_data: 'nav:provider' }] : []),
    ...(options.showMode ? [{ text: t(locale, 'button_mode'), callback_data: 'nav:mode' }] : []),
    ...(options.showAccess ? [{ text: t(locale, 'button_permissions'), callback_data: 'nav:permissions' }] : []),
  ];
  const secondRow = [
    { text: t(locale, 'button_models'), callback_data: 'nav:models' },
    ...(options.showThreads ? [{ text: t(locale, 'button_threads'), callback_data: 'nav:threads' }] : []),
  ];
  if (!options.hasBinding) {
    return [firstRow, secondRow].filter((row) => row.length > 0);
  }
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  const bindingRow = [
    ...(options.showReveal ? [{ text: t(locale, 'button_reveal'), callback_data: 'nav:reveal' }] : []),
    ...(options.showProvider ? [{ text: t(locale, 'button_provider'), callback_data: 'nav:provider' }] : []),
    ...(options.showMode ? [{ text: t(locale, 'button_mode'), callback_data: 'nav:mode' }] : []),
  ];
  if (bindingRow.length > 0) {
    rows.push(bindingRow);
  }
  const settingsRow = [
    ...(options.showAccess ? [{ text: t(locale, 'button_permissions'), callback_data: 'nav:permissions' }] : []),
    { text: t(locale, 'button_models'), callback_data: 'nav:models' },
  ];
  rows.push(settingsRow);
  if (options.showThreads) {
    rows.push([{ text: t(locale, 'button_threads'), callback_data: 'nav:threads' }]);
  }
  return rows;
}
