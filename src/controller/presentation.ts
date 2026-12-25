import path from 'node:path';
import type { BridgeEngineValue } from '../config.js';
import { t } from '../i18n.js';
export { normalizeRequestedEffort } from '../model_options.js';
import { parseTelegramScopeId } from '../telegram/scope.js';
import type {
  AccessPresetValue,
  AppLocale,
  AppThread,
  ApprovalPolicyValue,
  ChatSessionSettings,
  CollaborationModeValue,
  GeminiApprovalModeValue,
  ModelInfo,
  ReasoningEffortValue,
  SandboxModeValue,
  ServiceTierValue,
  ThreadGoal,
  ThreadGoalStatus,
} from '../types.js';
import type { ResolvedAccessMode } from './access.js';

type InlineButton = { text: string; callback_data: string };

interface ThreadLike {
  index?: number;
  threadId: string;
  name: string | null;
  preview: string;
  cwd: string | null;
  modelProvider: string | null;
  status: AppThread['status'];
  updatedAt: number;
}

interface ProviderProfileLike {
  id: string;
  displayName: string;
  providerLabel?: string | null;
  backendBaseUrl?: string | null;
}

export type ThreadHistoryPreviewStatus = 'complete' | 'partial' | 'failed' | 'interrupted';

export interface ThreadListPresentationState {
  offset: number;
  pageSize: number;
  hasPreviousPage: boolean;
  hasNextPage: boolean;
  archived: boolean;
  searchTerm?: string | null;
}

export interface ThreadHistoryPreviewTurn {
  userText: string | null;
  assistantText: string | null;
  status: ThreadHistoryPreviewStatus;
}

export function formatGoalMessage(locale: AppLocale, goal: ThreadGoal): string {
  const usageLines = formatGoalUsageLines(locale, goal);
  // Reserve room for the localized header, usage and timestamps. Clip the
  // display only, before HTML escaping, without splitting a surrogate pair.
  const objective = Array.from(goal.objective || t(locale, 'empty'));
  const preview = objective.length > 3700 ? objective.slice(0, 3699).join('') + '…' : objective.join('');
  return [
    t(locale, 'goal_title'),
    t(locale, 'goal_status', { value: escapeTelegramHtml(formatGoalStatusLabel(locale, goal.status)) }),
    t(locale, 'goal_thread', { value: escapeTelegramHtml(goal.threadId) }),
    '',
    t(locale, 'goal_objective', { value: escapeTelegramHtml(preview) }),
    ...(usageLines.length > 0 ? ['', ...usageLines] : []),
    goal.updatedAt ? t(locale, 'goal_updated_at', { value: escapeTelegramHtml(formatGoalTimestamp(goal.updatedAt)) }) : null,
  ].filter(Boolean).join('\n');
}

export function buildGoalKeyboard(locale: AppLocale, goal: ThreadGoal): InlineButton[][] {
  // Telegram limits callback_data to 64 bytes. Resolve the thread and
  // profile server-side against the original card's scope and message id.
  const rows: InlineButton[][] = [];
  if (goal.status === 'active') {
    rows.push([{ text: t(locale, 'button_goal_pause'), callback_data: 'goal:pause' }]);
  } else if (goal.status !== 'complete') {
    rows.push([{ text: t(locale, 'button_goal_resume'), callback_data: 'goal:resume' }]);
  }
  rows.push([
    { text: t(locale, 'button_goal_refresh'), callback_data: 'goal:refresh' },
    { text: t(locale, 'button_goal_clear'), callback_data: 'goal:clear' },
  ]);
  return rows;
}

export function formatGoalStatusLabel(locale: AppLocale, status: ThreadGoalStatus): string {
  switch (status) {
    case 'active':
      return t(locale, 'goal_status_active');
    case 'paused':
      return t(locale, 'goal_status_paused');
    case 'blocked':
      return t(locale, 'goal_status_blocked');
    case 'usageLimited':
      return t(locale, 'goal_status_usage_limited');
    case 'budgetLimited':
      return t(locale, 'goal_status_budget_limited');
    case 'complete':
      return t(locale, 'goal_status_complete');
  }
}

export function formatThreadsMessage(
  locale: AppLocale,
  threads: ThreadLike[],
  currentThreadId: string | null,
  searchTerm?: string | null,
  state?: ThreadListPresentationState,
  options: { allowThreadArchive?: boolean | undefined } = {},
): string {
  const archivedView = Boolean(state?.archived);
  if (threads.length === 0) {
    if (searchTerm) {
      return t(locale, 'threads_no_matches', { searchTerm: escapeTelegramHtml(searchTerm) });
    }
    return archivedView ? t(locale, 'threads_no_archived') : t(locale, 'threads_no_recent');
  }
  const currentThread = !archivedView && currentThreadId
    ? threads.find(thread => thread.threadId === currentThreadId) ?? null
    : null;
  const headerLines = [
    archivedView ? t(locale, 'threads_archived_title') : t(locale, 'threads_recent_title'),
    archivedView
      ? t(locale, 'threads_tap_to_restore')
      : (options.allowThreadArchive ? t(locale, 'threads_tap_to_manage') : t(locale, 'threads_tap_to_open')),
  ];
  if (searchTerm) {
    headerLines.push(t(locale, 'threads_filter', { searchTerm: escapeTelegramHtml(searchTerm) }));
  }
  if (state) {
    headerLines.push(t(locale, 'threads_range', {
      start: state.offset + 1,
      end: state.offset + threads.length,
    }));
  }
  if (currentThread) {
    const currentTitle = truncate(compactWhitespace(currentThread.name || currentThread.preview || t(locale, 'empty')), 40);
    headerLines.push(t(locale, 'threads_current', { title: escapeTelegramHtml(currentTitle) }));
    headerLines.push(escapeTelegramHtml([
      formatCwd(locale, currentThread.cwd),
      formatRelativeTime(locale, currentThread.updatedAt),
      formatStatusLabel(locale, currentThread.status),
    ].filter(Boolean).join(' | ')));
  }
  return headerLines.join('\n');
}

export function buildThreadsKeyboard(
  locale: AppLocale,
  threads: ThreadLike[],
  options: { archived?: boolean; allowThreadArchive?: boolean | undefined } = {},
): Array<Array<{ text: string; callback_data: string }>> {
  const archivedView = Boolean(options.archived);
  return threads.map((thread, index) => {
    const ordinal = typeof thread.index === 'number' ? thread.index + 1 : index + 1;
    const title = `${ordinal}. ${truncate(compactWhitespace(thread.name || thread.preview || t(locale, 'empty')), 22)}`;
    if (archivedView) {
      return [
        { text: title, callback_data: `thread:open:${thread.threadId}` },
        { text: t(locale, 'button_unarchive'), callback_data: `thread:unarchive:start:${thread.threadId}` },
      ];
    }
    const row: Array<{ text: string; callback_data: string }> = [
      { text: title, callback_data: `thread:open:${thread.threadId}` },
      { text: t(locale, 'button_rename'), callback_data: `thread:rename:start:${thread.threadId}` },
    ];
    if (options.allowThreadArchive) {
      row.push({ text: t(locale, 'button_archive'), callback_data: `thread:archive:start:${thread.threadId}` });
    }
    return row;
  });
}

export function buildThreadListKeyboard(
  locale: AppLocale,
  threads: ThreadLike[],
  state: ThreadListPresentationState,
  options: { allowThreadArchive?: boolean | undefined } = {},
): Array<Array<{ text: string; callback_data: string }>> {
  const rows = buildThreadsKeyboard(locale, threads, {
    archived: state.archived,
    allowThreadArchive: options.allowThreadArchive,
  });
  const navigationRow: InlineButton[] = [];
  if (state.hasPreviousPage) {
    navigationRow.push({ text: t(locale, 'button_prev_page'), callback_data: 'thread:list:prev' });
  }
  if (state.hasNextPage) {
    navigationRow.push({ text: t(locale, 'button_next_page'), callback_data: 'thread:list:next' });
  }
  if (navigationRow.length > 0) {
    rows.push(navigationRow);
  }
  if (state.searchTerm) {
    rows.push([{ text: t(locale, 'button_clear_filter'), callback_data: 'thread:list:clear' }]);
  }
  if (options.allowThreadArchive) {
    rows.push([{
      text: state.archived ? t(locale, 'button_show_active') : t(locale, 'button_show_archived'),
      callback_data: state.archived ? 'thread:list:view:active' : 'thread:list:view:archived',
    }]);
  }
  return rows;
}

export function formatThreadHistoryPreviewMessage(
  locale: AppLocale,
  thread: Pick<ThreadLike, 'threadId' | 'name' | 'preview'>,
  turns: ThreadHistoryPreviewTurn[],
): string {
  const title = truncate(compactWhitespace(thread.name || thread.preview || t(locale, 'untitled')), 48);
  const lines = [
    `<b>${escapeTelegramHtml(t(locale, 'thread_history_title'))}</b>`,
    t(locale, 'thread_history_switched_to', { value: escapeTelegramHtml(title) }),
    t(locale, 'thread_history_thread_id', { value: escapeTelegramHtml(thread.threadId) }),
  ];
  if (turns.length === 0) {
    lines.push('', escapeTelegramHtml(t(locale, 'thread_history_empty')));
    return lines.join('\n');
  }
  lines.push('', escapeTelegramHtml(t(locale, 'thread_history_recent_turns')));
  for (const [index, turn] of turns.entries()) {
    const userText = truncate(compactWhitespace(turn.userText || t(locale, 'empty')), 220);
    const assistantText = truncate(compactWhitespace(turn.assistantText || t(locale, 'thread_history_no_reply')), 280);
    lines.push('');
    lines.push(`<b>${escapeTelegramHtml(t(locale, 'thread_history_turn_label', { value: index + 1 }))}</b>`);
    lines.push(`${escapeTelegramHtml(t(locale, 'thread_history_you'))}: ${escapeTelegramHtml(userText)}`);
    lines.push(`${escapeTelegramHtml(formatThreadHistoryAssistantLabel(locale, turn.status))}: ${escapeTelegramHtml(assistantText)}`);
  }
  return lines.join('\n');
}

export function formatWhereMessage(
  locale: AppLocale,
  engine: BridgeEngineValue,
  thread: AppThread,
  settings: ChatSessionSettings | null,
  defaultCwd: string,
  access: ResolvedAccessMode,
  options: {
    showEffort?: boolean;
    showServiceTier?: boolean;
    showMode?: boolean;
    showAccess?: boolean;
    activeProfileLabel?: string | null;
  } = {},
): string {
  const showEffort = options.showEffort ?? true;
  const showServiceTier = options.showServiceTier ?? true;
  const showMode = options.showMode ?? true;
  const showAccess = options.showAccess ?? true;
  return [
    options.activeProfileLabel ? t(locale, 'where_active_profile', { value: options.activeProfileLabel }) : null,
    t(locale, 'where_thread', { value: thread.threadId }),
    t(locale, 'where_title', { value: thread.name || t(locale, 'untitled') }),
    t(locale, 'where_preview', { value: thread.preview || t(locale, 'empty') }),
    t(locale, 'where_configured_model', { value: formatModelDisplayName(settings?.model) ?? t(locale, 'server_default') }),
    showEffort ? t(locale, 'where_configured_effort', { value: settings?.reasoningEffort ?? t(locale, 'server_default') }) : null,
    formatConfiguredVariantLine(locale, 'where_configured_variant', settings),
    showServiceTier ? t(locale, 'where_configured_service_tier', { value: formatServiceTierLabel(locale, settings?.serviceTier ?? null) }) : null,
    showMode ? t(locale, 'where_mode', { value: formatEngineModeLabel(locale, engine, settings) }) : null,
    showAccess ? t(locale, 'where_access_preset', { value: formatAccessPresetLabel(locale, access.preset) }) : null,
    showAccess ? t(locale, 'where_approval_policy', { value: formatApprovalPolicyLabel(locale, access.approvalPolicy) }) : null,
    showAccess ? t(locale, 'where_sandbox_mode', { value: formatSandboxModeLabel(locale, access.sandboxMode) }) : null,
    t(locale, 'where_provider', { value: thread.modelProvider ?? t(locale, 'unknown') }),
    t(locale, 'where_status', { value: formatStatus(locale, thread.status) }),
    t(locale, 'where_cwd', { value: thread.cwd ?? defaultCwd }),
    t(locale, 'where_updated', { value: formatIsoTime(locale, thread.updatedAt) }),
  ].filter(Boolean).join('\n');
}

export function formatAccessSettingsMessage(locale: AppLocale, access: ResolvedAccessMode): string {
  return [
    t(locale, 'permissions_title'),
    t(locale, 'permissions_tap_to_change'),
    '',
    t(locale, 'permissions_preset', { value: escapeTelegramHtml(formatAccessPresetLabel(locale, access.preset)) }),
    t(locale, 'permissions_approval_policy', { value: escapeTelegramHtml(formatApprovalPolicyLabel(locale, access.approvalPolicy)) }),
    t(locale, 'permissions_sandbox_mode', { value: escapeTelegramHtml(formatSandboxModeLabel(locale, access.sandboxMode)) }),
  ].join('\n');
}

export function formatSettingsHomeMessage(
  locale: AppLocale,
  state: {
    scopeId: string;
    engine: BridgeEngineValue;
    instanceId: string | null;
    activeProfileLabel?: string | null;
    threadId: string | null;
    cwd: string | null;
    settings: ChatSessionSettings | null;
    access: ResolvedAccessMode;
    queueDepth: number;
    activeTurnId: string | null;
  },
  options: {
    showEffort?: boolean;
    showServiceTier?: boolean;
    showMode?: boolean;
    showAccess?: boolean;
    showPlanControls?: boolean;
  } = {},
): string {
  const showEffort = options.showEffort ?? true;
  const showServiceTier = options.showServiceTier ?? true;
  const showMode = options.showMode ?? true;
  const showAccess = options.showAccess ?? true;
  const showPlanControls = options.showPlanControls ?? true;
  return [
    t(locale, 'settings_home_title'),
    t(locale, 'settings_home_hint'),
    '',
    t(locale, 'status_engine', { value: escapeTelegramHtml(formatBridgeEngineLabel(locale, state.engine)) }),
    t(locale, 'status_instance', { value: escapeTelegramHtml(state.instanceId ?? t(locale, 'none')) }),
    state.activeProfileLabel
      ? t(locale, 'settings_active_profile', { value: escapeTelegramHtml(state.activeProfileLabel) })
      : null,
    t(locale, 'line_scope', { value: escapeTelegramHtml(formatTelegramScopeLabel(locale, state.scopeId)) }),
    t(locale, 'settings_current_thread', { value: escapeTelegramHtml(state.threadId ?? t(locale, 'none')) }),
    t(locale, 'line_cwd', { value: escapeTelegramHtml(state.cwd ?? t(locale, 'no_cwd')) }),
    state.activeTurnId ? t(locale, 'settings_active_turn', { value: escapeTelegramHtml(state.activeTurnId) }) : null,
    t(locale, 'settings_queue_depth', { value: state.queueDepth }),
    '',
    t(locale, 'status_configured_model', {
      value: escapeTelegramHtml(formatModelDisplayName(state.settings?.model) ?? t(locale, 'server_default')),
    }),
    showEffort
      ? t(locale, 'status_configured_effort', { value: escapeTelegramHtml(state.settings?.reasoningEffort ?? t(locale, 'server_default')) })
      : null,
    formatConfiguredVariantLine(locale, 'status_configured_variant', state.settings, true),
    showServiceTier
      ? t(locale, 'status_configured_service_tier', { value: escapeTelegramHtml(formatServiceTierLabel(locale, state.settings?.serviceTier ?? null)) })
      : null,
    showMode
      ? t(locale, 'status_mode', { value: escapeTelegramHtml(formatEngineModeLabel(locale, state.engine, state.settings)) })
      : null,
    showAccess
      ? t(locale, 'status_access_preset', { value: escapeTelegramHtml(formatAccessPresetLabel(locale, state.access.preset)) })
      : null,
    showPlanControls ? t(locale, 'settings_plan_gate', {
      value: t(locale, (state.settings?.confirmPlanBeforeExecute ?? true) ? 'yes' : 'no'),
    }) : null,
    t(locale, 'settings_auto_queue', {
      value: t(locale, (state.settings?.autoQueueMessages ?? true) ? 'yes' : 'no'),
    }),
    showPlanControls ? t(locale, 'settings_plan_history', {
      value: t(locale, (state.settings?.persistPlanHistory ?? true) ? 'yes' : 'no'),
    }) : null,
  ].filter(Boolean).join('\n');
}

export function formatModeSettingsMessage(
  locale: AppLocale,
  engine: BridgeEngineValue,
  scopeId: string,
  settings: ChatSessionSettings | null,
): string {
  return [
    t(locale, 'mode_title'),
    engine === 'gemini' ? t(locale, 'mode_tap_to_change_gemini') : t(locale, 'mode_tap_to_change_codex'),
    '',
    t(locale, 'line_scope', { value: escapeTelegramHtml(formatTelegramScopeLabel(locale, scopeId)) }),
    t(locale, 'mode_current', { value: escapeTelegramHtml(formatEngineModeLabel(locale, engine, settings)) }),
  ].join('\n');
}

export function buildModeSettingsKeyboard(
  locale: AppLocale,
  engine: BridgeEngineValue,
  settings: ChatSessionSettings | null,
): InlineButton[][] {
  if (engine === 'gemini') {
    const current = settings?.geminiApprovalMode ?? null;
    return [[
      {
        text: `${current === null || current === 'default' ? '• ' : ''}${t(locale, 'mode_default')}`,
        callback_data: 'settings:mode:default',
      },
      {
        text: `${current === 'auto_edit' ? '• ' : ''}${t(locale, 'mode_auto_edit')}`,
        callback_data: 'settings:mode:auto_edit',
      },
    ], [
      {
        text: `${current === 'yolo' ? '• ' : ''}${t(locale, 'mode_yolo')}`,
        callback_data: 'settings:mode:yolo',
      },
      {
        text: `${current === 'plan' ? '• ' : ''}${t(locale, 'mode_plan')}`,
        callback_data: 'settings:mode:plan',
      },
    ], [
      {
        text: t(locale, 'button_settings_home'),
        callback_data: 'settings:home',
      },
    ]];
  }
  const current = settings?.collaborationMode ?? null;
  return [[
    {
      text: `${current === null || current === 'default' ? '• ' : ''}${t(locale, 'mode_default')}`,
      callback_data: 'settings:mode:default',
    },
    {
      text: `${current === 'plan' ? '• ' : ''}${t(locale, 'mode_plan')}`,
      callback_data: 'settings:mode:plan',
    },
  ], [
    {
      text: t(locale, 'button_settings_home'),
      callback_data: 'settings:home',
    },
  ]];
}

export function buildAccessSettingsKeyboard(locale: AppLocale, access: ResolvedAccessMode): InlineButton[][] {
  const currentPreset = access.preset;
  const buttons: InlineButton[] = [
    {
      text: `${currentPreset === 'read-only' ? '• ' : ''}${t(locale, 'access_preset_read_only')}`,
      callback_data: 'settings:access:read-only',
    },
    {
      text: `${currentPreset === 'default' ? '• ' : ''}${t(locale, 'access_preset_default')}`,
      callback_data: 'settings:access:default',
    },
    {
      text: `${currentPreset === 'full-access' ? '• ' : ''}${t(locale, 'access_preset_full_access')}`,
      callback_data: 'settings:access:full-access',
    },
  ];
  return [buttons, [{
    text: t(locale, 'button_settings_home'),
    callback_data: 'settings:home',
  }]];
}

export function formatModelSettingsMessage(
  locale: AppLocale,
  models: ModelInfo[],
  settings: ChatSessionSettings | null,
  options: {
    showEffort?: boolean;
    showServiceTier?: boolean;
  } = {},
): string {
  const showEffort = options.showEffort ?? true;
  const showServiceTier = options.showServiceTier ?? true;
  const selectedModel = resolveCurrentModel(models, settings?.model ?? null);
  const selectedModelLabel = formatModelDisplayName(settings?.model) ?? t(locale, 'server_default');
  const selectedEffort = settings?.reasoningEffort ?? null;
  const selectedVariant = resolveConfiguredModelVariant(selectedModel, settings);
  const selectedServiceTier = settings?.serviceTier ?? null;
  const supportedEfforts = selectedModel?.supportedReasoningEfforts ?? [];
  const supportedVariants = selectedModel?.supportedVariants ?? [];

  return [
    t(locale, 'models_title'),
    t(locale, 'models_tap_to_change'),
    '',
    t(locale, 'models_model', { value: escapeTelegramHtml(selectedModelLabel) }),
    showEffort ? t(locale, 'models_effort', { value: escapeTelegramHtml(selectedEffort ?? t(locale, 'server_default')) }) : null,
    supportedVariants.length > 0
      ? t(locale, 'models_variant', { value: escapeTelegramHtml(selectedVariant ?? t(locale, 'server_default')) })
      : null,
    showServiceTier ? t(locale, 'models_service_tier', { value: escapeTelegramHtml(formatServiceTierLabel(locale, selectedServiceTier)) }) : null,
    selectedModel
      ? t(locale, 'models_current_default_target', {
          value: escapeTelegramHtml(formatModelDisplayName(selectedModel.model) ?? selectedModel.model),
        })
      : null,
    showEffort && supportedEfforts.length > 0
      ? t(locale, 'models_supported_efforts', { value: escapeTelegramHtml(supportedEfforts.join(', ')) })
      : showEffort
        ? t(locale, 'models_supported_efforts_unknown')
        : null,
    supportedVariants.length > 0
      ? t(locale, 'models_supported_variants', { value: escapeTelegramHtml(supportedVariants.join(', ')) })
      : null,
  ].filter(Boolean).join('\n');
}

export function buildModelSettingsKeyboard(
  locale: AppLocale,
  models: ModelInfo[],
  settings: ChatSessionSettings | null,
  options: {
    showEffort?: boolean;
    showServiceTier?: boolean;
  } = {},
): InlineButton[][] {
  const showEffort = options.showEffort ?? true;
  const showServiceTier = options.showServiceTier ?? true;
  const currentModel = settings?.model ?? null;
  const effectiveModel = resolveCurrentModel(models, currentModel);
  const efforts = effectiveModel?.supportedReasoningEfforts ?? [];
  const variants = effectiveModel?.supportedVariants ?? [];
  const selectedVariant = resolveConfiguredModelVariant(effectiveModel, settings);

  const modelButtons: InlineButton[] = [
    {
      text: currentModel === null ? `• ${t(locale, 'button_auto')}` : t(locale, 'button_auto'),
      callback_data: 'settings:model:default',
    },
    ...models.map((model) => ({
      text: `${currentModel === model.model ? '• ' : ''}${truncate(formatModelDisplayName(model.model) ?? model.model, 14)}`,
      callback_data: `settings:model:${encodeURIComponent(model.model)}`,
    })),
  ];

  const effortButtons: InlineButton[] = [
    {
      text: settings?.reasoningEffort === null ? `• ${t(locale, 'button_auto')}` : t(locale, 'button_auto'),
      callback_data: 'settings:effort:default',
    },
    ...efforts.map((effort) => ({
      text: `${settings?.reasoningEffort === effort ? '• ' : ''}${effort}`,
      callback_data: `settings:effort:${effort}`,
    })),
  ];
  const variantButtons: InlineButton[] = variants.length === 0
    ? []
    : [
        {
          text: selectedVariant === null ? `• ${t(locale, 'button_auto')}` : t(locale, 'button_auto'),
          callback_data: 'settings:variant:default',
        },
        ...variants.map((variant) => ({
          text: `${selectedVariant === variant ? '• ' : ''}${truncate(variant, 14)}`,
          callback_data: `settings:variant:${encodeURIComponent(variant)}`,
        })),
      ];
  const serviceTierButtons: InlineButton[] = [
    {
      text: settings?.serviceTier === null ? `• ${t(locale, 'button_auto')}` : t(locale, 'button_auto'),
      callback_data: 'settings:tier:default',
    },
    {
      text: `${settings?.serviceTier === 'fast' ? '• ' : ''}${t(locale, 'service_tier_fast')}`,
      callback_data: 'settings:tier:fast',
    },
    {
      text: `${settings?.serviceTier === 'flex' ? '• ' : ''}${t(locale, 'service_tier_flex')}`,
      callback_data: 'settings:tier:flex',
    },
  ];

  return [
    ...chunkButtons(modelButtons, 2),
    ...(showEffort ? chunkButtons(effortButtons, 3) : []),
    ...chunkButtons(variantButtons, 3),
    ...(showServiceTier ? [serviceTierButtons.filter((button) =>
      !effectiveModel?.supportedServiceTiers || button.callback_data === 'settings:tier:default'
      || effectiveModel.supportedServiceTiers.some((tier) => button.callback_data === `settings:tier:${tier}`),
    )] : []),
    [{
      text: t(locale, 'button_settings_home'),
      callback_data: 'settings:home',
    }],
  ];
}

export function buildSettingsHomeKeyboard(
  locale: AppLocale,
  settings: ChatSessionSettings | null,
  options: {
    showProvider?: boolean;
    showMode?: boolean;
    showAccess?: boolean;
    showPlanControls?: boolean;
  } = {},
): InlineButton[][] {
  const showProvider = options.showProvider ?? false;
  const showMode = options.showMode ?? true;
  const showAccess = options.showAccess ?? true;
  const showPlanControls = options.showPlanControls ?? true;
  const planGateOn = settings?.confirmPlanBeforeExecute ?? true;
  const autoQueueOn = settings?.autoQueueMessages ?? true;
  const historyOn = settings?.persistPlanHistory ?? true;
  const navButtons: InlineButton[] = [
    { text: t(locale, 'button_models'), callback_data: 'nav:models' },
    ...(showProvider ? [{ text: t(locale, 'button_provider'), callback_data: 'nav:provider' }] : []),
    ...(showMode ? [{ text: t(locale, 'button_mode'), callback_data: 'nav:mode' }] : []),
    ...(showAccess ? [{ text: t(locale, 'button_permissions'), callback_data: 'nav:permissions' }] : []),
  ];
  return [
    navButtons,
    ...(showPlanControls ? [[{
      text: t(locale, 'settings_toggle_plan_gate', { value: t(locale, planGateOn ? 'yes' : 'no') }),
      callback_data: `settings:plan-gate:${planGateOn ? 'off' : 'on'}`,
    }]] : []),
    [{
      text: t(locale, 'settings_toggle_auto_queue', { value: t(locale, autoQueueOn ? 'yes' : 'no') }),
      callback_data: `settings:queue:${autoQueueOn ? 'off' : 'on'}`,
    }],
    ...(showPlanControls ? [[{
      text: t(locale, 'settings_toggle_history', { value: t(locale, historyOn ? 'yes' : 'no') }),
      callback_data: `settings:history:${historyOn ? 'off' : 'on'}`,
    }]] : []),
  ];
}

export function formatProviderSettingsMessage(
  locale: AppLocale,
  scopeId: string,
  activeProfile: ProviderProfileLike,
  currentThreadId: string | null,
): string {
  return [
    t(locale, 'provider_title'),
    t(locale, 'provider_tap_to_change'),
    '',
    t(locale, 'line_scope', { value: escapeTelegramHtml(formatTelegramScopeLabel(locale, scopeId)) }),
    t(locale, 'provider_current', { value: escapeTelegramHtml(formatProviderProfileLabel(activeProfile)) }),
    activeProfile.providerLabel
      ? t(locale, 'status_effective_provider', { value: escapeTelegramHtml(activeProfile.providerLabel) })
      : null,
    activeProfile.backendBaseUrl
      ? t(locale, 'provider_backend', { value: escapeTelegramHtml(activeProfile.backendBaseUrl) })
      : null,
    t(locale, 'provider_current_thread', { value: escapeTelegramHtml(currentThreadId ?? t(locale, 'none')) }),
    '',
    t(locale, 'provider_scope_isolated'),
  ].filter(Boolean).join('\n');
}

export function buildProviderSettingsKeyboard(
  locale: AppLocale,
  profiles: ProviderProfileLike[],
  activeProfileId: string,
): InlineButton[][] {
  const profileButtons: InlineButton[] = profiles.map((profile) => ({
    text: `${profile.id === activeProfileId ? '• ' : ''}${truncate(profile.displayName, 18)}`,
    callback_data: `settings:provider:${encodeURIComponent(profile.id)}`,
  }));
  return [
    ...chunkButtons(profileButtons, 2),
    [{
      text: t(locale, 'button_settings_home'),
      callback_data: 'settings:home',
    }],
  ];
}

export function formatProviderProfileLabel(profile: ProviderProfileLike): string {
  return profile.displayName === profile.id ? profile.id : `${profile.displayName} (${profile.id})`;
}

export function resolveRequestedModel(models: ModelInfo[], requested: string): ModelInfo | null {
  const normalized = requested.trim().toLowerCase();
  return models.find(model => (
    model.model.toLowerCase() === normalized
    || (formatModelDisplayName(model.model)?.toLowerCase() ?? '') === normalized
    || model.id.toLowerCase() === normalized
    || model.displayName.toLowerCase() === normalized
  )) ?? null;
}

export function resolveCurrentModel(models: ModelInfo[], currentModel: string | null): ModelInfo | null {
  if (currentModel) {
    const current = resolveRequestedModel(models, currentModel);
    if (current) return current;
  }
  return models.find(model => model.isDefault) ?? null;
}

export function normalizeRequestedModelVariant(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }
  const lower = normalized.toLowerCase();
  if (lower === 'auto' || lower === 'default' || lower === 'reset' || lower === 'off') {
    return null;
  }
  return normalized;
}

export function normalizeRequestedServiceTier(value: string): ServiceTierValue | null | undefined {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === 'auto' || normalized === 'default' || normalized === 'reset' || normalized === 'off') {
    return null;
  }
  if (normalized === 'fast' || normalized === 'priority' || normalized === 'on') {
    return 'fast';
  }
  if (normalized === 'flex') {
    return 'flex';
  }
  return undefined;
}

export function clampEffortToModel(
  model: ModelInfo | null,
  effort: ReasoningEffortValue | null,
): { effort: ReasoningEffortValue | null; adjustedFrom: ReasoningEffortValue | null } {
  if (!model || !effort) {
    return { effort, adjustedFrom: null };
  }
  if (model.supportedReasoningEfforts.includes(effort)) {
    return { effort, adjustedFrom: null };
  }
  return { effort: model.defaultReasoningEffort, adjustedFrom: effort };
}

export function clampVariantToModel(
  model: ModelInfo | null,
  variant: string | null | undefined,
  fallbackEffort: ReasoningEffortValue | null = null,
): { variant: string | null; adjustedFrom: string | null } {
  const normalizedVariant = normalizeRequestedModelVariant(variant);
  if (!model) {
    return { variant: normalizedVariant, adjustedFrom: null };
  }
  const supportedVariants = model.supportedVariants ?? [];
  if (supportedVariants.length === 0) {
    return normalizedVariant === null
      ? { variant: null, adjustedFrom: null }
      : { variant: null, adjustedFrom: normalizedVariant };
  }
  if (normalizedVariant && supportedVariants.includes(normalizedVariant)) {
    return { variant: normalizedVariant, adjustedFrom: null };
  }
  if (fallbackEffort && supportedVariants.includes(fallbackEffort)) {
    return { variant: fallbackEffort, adjustedFrom: normalizedVariant };
  }
  return { variant: null, adjustedFrom: normalizedVariant };
}

export function formatAccessPresetLabel(locale: AppLocale, preset: AccessPresetValue): string {
  if (preset === 'read-only') return t(locale, 'access_preset_read_only');
  if (preset === 'full-access') return t(locale, 'access_preset_full_access');
  return t(locale, 'access_preset_default');
}

export function formatApprovalPolicyLabel(locale: AppLocale, policy: ApprovalPolicyValue): string {
  if (policy === 'never') return t(locale, 'approval_policy_never');
  if (policy === 'untrusted') return t(locale, 'approval_policy_untrusted');
  if (policy === 'on-failure') return t(locale, 'approval_policy_on_failure');
  return t(locale, 'approval_policy_on_request');
}

export function formatCollaborationModeLabel(locale: AppLocale, mode: CollaborationModeValue | null): string {
  if (mode === 'plan') return t(locale, 'mode_plan');
  return t(locale, 'mode_default');
}

export function formatGeminiApprovalModeLabel(locale: AppLocale, mode: GeminiApprovalModeValue | null | undefined): string {
  if (mode === 'auto_edit') return t(locale, 'mode_auto_edit');
  if (mode === 'yolo') return t(locale, 'mode_yolo');
  if (mode === 'plan') return t(locale, 'mode_plan');
  return t(locale, 'mode_default');
}

export function formatEngineModeLabel(
  locale: AppLocale,
  engine: BridgeEngineValue,
  settings: ChatSessionSettings | null,
): string {
  return engine === 'gemini'
    ? formatGeminiApprovalModeLabel(locale, settings?.geminiApprovalMode ?? null)
    : formatCollaborationModeLabel(locale, settings?.collaborationMode ?? null);
}

export function formatBridgeEngineLabel(locale: AppLocale, engine: BridgeEngineValue): string {
  if (engine === 'gemini') {
    return t(locale, 'engine_gemini');
  }
  if (engine === 'claude') {
    return t(locale, 'engine_claude');
  }
  if (engine === 'opencode') {
    return t(locale, 'engine_opencode');
  }
  return t(locale, 'engine_codex');
}

export function formatTelegramScopeLabel(locale: AppLocale, scopeId: string): string {
  try {
    const scope = parseTelegramScopeId(scopeId);
    if (scope.topicId === null) {
      return t(locale, 'scope_root', { chatId: scope.chatId });
    }
    return t(locale, 'scope_topic', { chatId: scope.chatId, topicId: scope.topicId });
  } catch {
    return scopeId;
  }
}

export function formatServiceTierLabel(locale: AppLocale, tier: ServiceTierValue | null): string {
  if (tier === 'fast') return t(locale, 'service_tier_fast');
  if (tier === 'flex') return t(locale, 'service_tier_flex');
  return t(locale, 'server_default');
}

export function formatModelDisplayName(model: string | null | undefined): string | null {
  if (!model) return null;
  const stripped = model.replace(/^[^/]+\//, '');
  return stripped.length > 0 ? stripped : model;
}

export function formatSandboxModeLabel(locale: AppLocale, mode: SandboxModeValue): string {
  if (mode === 'danger-full-access') return t(locale, 'sandbox_mode_danger_full_access');
  if (mode === 'read-only') return t(locale, 'sandbox_mode_read_only');
  return t(locale, 'sandbox_mode_workspace_write');
}

function formatStatus(locale: AppLocale, status: AppThread['status']): string {
  switch (status) {
    case 'active':
      return t(locale, 'status_active');
    case 'notLoaded':
      return t(locale, 'status_not_loaded');
    case 'systemError':
      return t(locale, 'status_error');
    default:
      return t(locale, 'status_idle');
  }
}

function formatStatusLabel(locale: AppLocale, status: AppThread['status']): string {
  if (status === 'active') return t(locale, 'status_active');
  if (status === 'systemError') return t(locale, 'status_error');
  return '';
}

function formatGoalUsageLines(locale: AppLocale, goal: ThreadGoal): string[] {
  const lines: string[] = [];
  if (goal.tokensUsed !== null || goal.tokenBudget !== null) {
    const tokens = goal.tokenBudget !== null
      ? `${goal.tokensUsed ?? 0} / ${goal.tokenBudget}`
      : String(goal.tokensUsed ?? 0);
    lines.push(t(locale, 'goal_usage_tokens', { value: tokens }));
  }
  if (goal.timeUsedSeconds !== null) {
    lines.push(t(locale, 'goal_usage_time', { value: formatDuration(locale, goal.timeUsedSeconds) }));
  }
  return lines;
}

function formatGoalTimestamp(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

function formatDuration(locale: AppLocale, seconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  if (safeSeconds < 60) {
    return locale === 'zh' ? `${safeSeconds}秒` : `${safeSeconds}s`;
  }
  if (safeSeconds < 3600) {
    const minutes = Math.floor(safeSeconds / 60);
    return locale === 'zh' ? `${minutes}分钟` : `${minutes}m`;
  }
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  if (locale === 'zh') {
    return minutes > 0 ? `${hours}小时${minutes}分钟` : `${hours}小时`;
  }
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function formatCwd(locale: AppLocale, cwd: string | null): string {
  if (!cwd) return t(locale, 'no_cwd');
  const base = path.basename(cwd);
  return base || cwd;
}

function formatThreadHistoryAssistantLabel(locale: AppLocale, status: ThreadHistoryPreviewStatus): string {
  if (status === 'failed') return t(locale, 'thread_history_codex_failed');
  if (status === 'interrupted') return t(locale, 'thread_history_codex_interrupted');
  if (status === 'partial') return t(locale, 'thread_history_codex_partial');
  return t(locale, 'thread_history_codex');
}

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 3)}...`;
}

function formatRelativeTime(locale: AppLocale, unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return t(locale, 'unknown');
  const deltaSeconds = Math.max(0, Math.floor(Date.now() / 1000) - Math.floor(unixSeconds));
  if (locale === 'zh') {
    if (deltaSeconds < 60) return `${deltaSeconds}秒前`;
    if (deltaSeconds < 3600) return `${Math.floor(deltaSeconds / 60)}分钟前`;
    if (deltaSeconds < 86_400) return `${Math.floor(deltaSeconds / 3600)}小时前`;
    return `${Math.floor(deltaSeconds / 86_400)}天前`;
  }
  if (locale === 'fr') {
    if (deltaSeconds < 60) return `il y a ${deltaSeconds} s`;
    if (deltaSeconds < 3600) return `il y a ${Math.floor(deltaSeconds / 60)} min`;
    if (deltaSeconds < 86_400) return `il y a ${Math.floor(deltaSeconds / 3600)} h`;
    return `il y a ${Math.floor(deltaSeconds / 86_400)} j`;
  }
  if (deltaSeconds < 60) return `${deltaSeconds}s ago`;
  if (deltaSeconds < 3600) return `${Math.floor(deltaSeconds / 60)}m ago`;
  if (deltaSeconds < 86_400) return `${Math.floor(deltaSeconds / 3600)}h ago`;
  return `${Math.floor(deltaSeconds / 86_400)}d ago`;
}

function formatIsoTime(locale: AppLocale, unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return t(locale, 'unknown');
  return new Date(unixSeconds * 1000).toISOString();
}

function escapeTelegramHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function resolveConfiguredModelVariant(model: ModelInfo | null, settings: ChatSessionSettings | null): string | null {
  const supportedVariants = model?.supportedVariants ?? [];
  if (supportedVariants.length === 0) {
    return null;
  }
  const explicit = normalizeRequestedModelVariant(settings?.modelVariant ?? null);
  if (explicit && supportedVariants.includes(explicit)) {
    return explicit;
  }
  const effort = settings?.reasoningEffort ?? null;
  if (effort && supportedVariants.includes(effort)) {
    return effort;
  }
  return null;
}

function formatConfiguredVariantLine(
  locale: AppLocale,
  key: 'status_configured_variant' | 'where_configured_variant',
  settings: ChatSessionSettings | null,
  escape = false,
): string | null {
  const variant = normalizeRequestedModelVariant(settings?.modelVariant ?? null);
  if (!variant) {
    return null;
  }
  return t(locale, key, { value: escape ? escapeTelegramHtml(variant) : variant });
}

function chunkButtons(buttons: InlineButton[], width: number): InlineButton[][] {
  const rows: InlineButton[][] = [];
  for (let index = 0; index < buttons.length; index += width) {
    rows.push(buttons.slice(index, index + width));
  }
  return rows;
}
