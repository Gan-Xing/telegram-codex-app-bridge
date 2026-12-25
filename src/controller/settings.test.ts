import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AppConfig } from '../config.js';
import type { EngineCapabilities } from '../engine/types.js';
import { Logger } from '../logger.js';
import { BridgeStore } from '../store/database.js';
import type { TelegramCallbackEvent } from '../telegram/gateway.js';
import type { ModelInfo } from '../types.js';
import { createBridgeComposition } from './composition.js';

function withComposition(run: (
  composition: ReturnType<typeof createBridgeComposition>,
  store: BridgeStore,
  bot: ReturnType<typeof makeBot>,
) => Promise<void>, options: {
  config?: Partial<AppConfig>;
  app?: ReturnType<typeof makeApp>;
} = {}): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-codex-settings-'));
  const store = new BridgeStore(path.join(tempDir, 'bridge.sqlite'));
  const bot = makeBot();
  const composition = createBridgeComposition(
    makeConfig(tempDir, options.config),
    store,
    new Logger('error', path.join(tempDir, 'bridge.log')),
    bot as any,
    (options.app ?? makeApp()) as any,
  );
  return Promise.resolve(run(composition, store, bot)).finally(() => {
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
}

function makeConfig(tempDir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  const baseConfig: AppConfig = {
    envFile: path.join(tempDir, '.env'),
    bridgeEngine: 'codex',
    bridgeInstanceId: null,
    bridgeHome: tempDir,
    tgBotToken: 'token',
    tgAllowedUserId: 'user-1',
    tgAllowedChatId: null,
    tgAllowedTopicId: null,
    codexCliBin: 'codex',
    codexProviderProfiles: [{
      id: 'openai-native',
      displayName: 'OpenAI Codex',
      cliBin: 'codex',
      modelCatalogPath: null,
      modelCatalog: [],
      defaultModel: null,
    }],
    codexDefaultProviderProfileId: 'openai-native',
    geminiCliBin: 'gemini',
    geminiDefaultModel: 'gemini-3-pro-preview',
    geminiModelAllowlist: ['gemini-3-pro-preview'],
    geminiIncludeDirectories: [],
    geminiHeadlessTimeoutMs: 300_000,
    codexAppAutolaunch: false,
    codexAppLaunchCmd: '',
    codexAppSyncOnOpen: false,
    codexAppSyncOnTurnComplete: false,
    storePath: path.join(tempDir, 'bridge.sqlite'),
    logLevel: 'error',
    defaultCwd: '/tmp/demo',
    defaultApprovalPolicy: 'on-request',
    defaultSandboxMode: 'workspace-write',
    telegramPollIntervalMs: 1000,
    telegramPreviewThrottleMs: 50,
    threadListLimit: 10,
    statusPath: path.join(tempDir, 'status.json'),
    logPath: path.join(tempDir, 'bridge.log'),
    lockPath: path.join(tempDir, 'bridge.lock'),
  };
  return {
    ...baseConfig,
    ...overrides,
    codexProviderProfiles: overrides.codexProviderProfiles ?? baseConfig.codexProviderProfiles,
    codexDefaultProviderProfileId: overrides.codexDefaultProviderProfileId ?? baseConfig.codexDefaultProviderProfileId,
  };
}

function makeBot() {
  return {
    answers: [] as string[],
    edits: [] as Array<{ messageId: number; text: string; keyboard: unknown }>,
    messages: [] as string[],
    async answerCallback(_id: string, text: string) {
      this.answers.push(text);
    },
    async editHtmlMessage(_chatId: string, messageId: number, text: string, keyboard?: unknown) {
      this.edits.push({ messageId, text, keyboard: keyboard ?? null });
    },
    async sendHtmlMessage() { return 77; },
    async sendMessage(_chatId: string, text: string) {
      this.messages.push(text);
      return 77;
    },
    async editMessage() {},
    async clearMessageInlineKeyboard() {},
    async deleteMessage() {},
    async sendTypingInThread() {},
    async sendMessageDraft() {},
    async start() {},
    stop() {},
    username: 'bot',
  };
}

function makeApp(options: {
  capabilities?: Partial<EngineCapabilities> | null;
  models?: ModelInfo[];
} = {}) {
  const models: ModelInfo[] = options.models ?? [{
    id: 'model-gpt-5',
    model: 'gpt-5',
    displayName: 'OpenAI gpt-5',
    description: 'Reasoning model',
    isDefault: true,
    supportedReasoningEfforts: ['medium', 'high'],
    defaultReasoningEffort: 'medium',
  }];
  return {
    capabilities: options.capabilities ?? null,
    isConnected() {
      return true;
    },
    getUserAgent() {
      return 'test-agent';
    },
    async listModels() {
      return models;
    },
  };
}

function makeCallback(data: string): TelegramCallbackEvent {
  return {
    chatId: 'chat-1',
    topicId: null,
    scopeId: 'chat-1',
    userId: 'user-1',
    data,
    callbackQueryId: 'cb-1',
    messageId: 77,
    languageCode: 'en',
  };
}

test('settings callback toggles guided-plan preferences and refreshes the settings home panel', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');
    store.setChatGuidedPlanPreferences('chat-1', {
      confirmPlanBeforeExecute: true,
      autoQueueMessages: true,
      persistPlanHistory: true,
    });
    store.setBinding('chat-1', 'thread-1', '/tmp/demo');

    await composition.telegramRouter.handleCallback(makeCallback('settings:queue:off'));

    const settings = store.getChatSettings('chat-1');
    assert.equal(settings?.autoQueueMessages, false);
    assert.match(bot.edits[0]?.text ?? '', /<b>Settings<\/b>/);
    assert.match(bot.answers[0] ?? '', /Auto queue: no/);
  });
});

test('settings callback updates service tier inside the model settings panel', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');

    await composition.telegramRouter.handleCallback(makeCallback('settings:tier:flex'));

    const settings = store.getChatSettings('chat-1');
    assert.equal(settings?.serviceTier, 'flex');
    assert.match(bot.edits[0]?.text ?? '', /Service tier: <b>Flex<\/b>/);
    assert.match(bot.answers[0] ?? '', /Service tier: Flex/);
  });
});

test('settings callback shows stripped model name for cliproxyapi models', async () => {
  await withComposition(async (composition, _store, bot) => {
    await composition.telegramRouter.handleCallback(makeCallback('settings:model:cliproxyapi%2Fgpt-5'));

    assert.match(bot.edits[0]?.text ?? '', /Model: <b>gpt-5<\/b>/);
    assert.match(bot.answers[0] ?? '', /Model: gpt-5/);
  }, {
    app: makeApp({
      models: [{
        id: 'model-gpt-5',
        model: 'cliproxyapi/gpt-5',
        displayName: 'cliproxyapi/gpt-5',
        description: 'Reasoning model',
        isDefault: true,
        supportedReasoningEfforts: ['medium', 'high'],
        defaultReasoningEffort: 'medium',
      }],
    }),
  });
});

test('settings callback updates explicit model variant for OpenCode-style models', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatSettings('chat-1', 'cliproxy/gpt-5', 'high', 'en', 'high');

    await composition.telegramRouter.handleCallback(makeCallback('settings:variant:max'));

    const settings = store.getChatSettings('chat-1');
    assert.equal(settings?.modelVariant, 'max');
    assert.equal(settings?.reasoningEffort, null);
    assert.match(bot.edits[0]?.text ?? '', /Variant: <b>max<\/b>/);
    assert.match(bot.answers[0] ?? '', /Variant: max/);
  }, {
    config: {
      bridgeEngine: 'opencode',
      bridgeInstanceId: 'linux144-opencode',
    },
    app: makeApp({
      models: [{
        id: 'cliproxy/gpt-5',
        model: 'cliproxy/gpt-5',
        displayName: 'CLIProxyAPI: GPT-5',
        description: 'OpenCode provider model',
        isDefault: true,
        supportedReasoningEfforts: ['medium', 'high'],
        defaultReasoningEffort: 'medium',
        supportedVariants: ['medium', 'high', 'max'],
        variantReasoningEfforts: {
          medium: 'medium',
          high: 'high',
          max: null,
        },
      }],
    }),
  });
});

test('mode callback clears pending guided-plan prompts and shows the current scope', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');
    store.setChatCollaborationMode('chat-1', 'plan');
    store.savePlanSession({
      sessionId: 'session-1',
      chatId: 'chat-1',
      threadId: 'thread-1',
      sourceTurnId: 'turn-1',
      executionTurnId: null,
      state: 'awaiting_plan_confirmation',
      confirmationRequired: true,
      confirmedPlanVersion: null,
      latestPlanVersion: 1,
      currentPromptId: 'prompt-1',
      currentApprovalId: null,
      queueDepth: 0,
      lastPlanMessageId: 10,
      lastPromptMessageId: 77,
      lastApprovalMessageId: null,
      createdAt: 1000,
      updatedAt: 1001,
      resolvedAt: null,
    });

    await composition.telegramRouter.handleCallback(makeCallback('settings:mode:default'));

    assert.equal(store.getChatSettings('chat-1')?.collaborationMode, null);
    assert.equal(store.getPlanSession('session-1')?.state, 'cancelled');
    assert.match(bot.edits[0]?.text ?? '', /Scope: chat-1 \/ root/);
    assert.match(bot.answers[0] ?? '', /Mode: Default/);
  });
});

test('/plan off resets mode to default instead of storing a separate mode value', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatCollaborationMode('chat-1', 'plan');

    await composition.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', 'plan', ['off']);

    assert.equal(store.getChatSettings('chat-1')?.collaborationMode, null);
    assert.match(bot.messages.at(-1) ?? '', /Scope: chat-1 \/ root/);
  });
});

test('/mode is blocked while a turn is active', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatCollaborationMode('chat-1', 'plan');
    composition.activeTurns.set('turn-1', { turnId: 'turn-1', scopeId: 'chat-1' } as any);

    await composition.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', 'mode', ['default']);

    assert.equal(store.getChatSettings('chat-1')?.collaborationMode, 'plan');
    assert.match(bot.messages.at(-1) ?? '', /Wait for the current turn to finish/i);
  });
});

test('/fast sets service tier for the next turn', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');

    await composition.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', 'fast', []);

    assert.equal(store.getChatSettings('chat-1')?.serviceTier, 'fast');
    assert.match(bot.messages.at(-1) ?? '', /Configured service tier: Fast/);
  });
});

test('Codex effort commands and buttons follow the selected model catalog', async () => {
  const app = makeApp({ models: [{
    id: 'new-model', model: 'new-model', displayName: 'New', description: '', isDefault: true,
    supportedReasoningEfforts: ['high', 'max', 'ultra', 'persistent', 'new-level'],
    defaultReasoningEffort: 'high', supportedServiceTiers: ['fast'],
  }, {
    id: 'basic', model: 'basic', displayName: 'Basic', description: '', isDefault: false,
    supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'low', supportedServiceTiers: [],
  }] });
  await withComposition(async (c, store, bot) => {
    const command = (name: string, value: string) => c.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', name, [value]);
    const current = () => store.getChatSettings('chat-1');
    await command('effort', 'MAX');
    assert.equal(current()?.reasoningEffort, 'max');
    await command('effort', 'ultra');
    assert.equal(current()?.reasoningEffort, 'ultra');
    await c.telegramRouter.handleCallback(makeCallback('settings:effort:persistent'));
    assert.equal(current()?.reasoningEffort, 'persistent');
    const keyboard = JSON.stringify(bot.edits.at(-1)?.keyboard);
    assert.ok(keyboard.includes('settings:tier:fast') && !keyboard.includes('settings:tier:flex'));
    await command('effort', 'new-level');
    await command('effort', 'bogus');
    assert.equal(current()?.reasoningEffort, 'new-level');
    await command('tier', 'priority');
    await command('tier', 'flex');
    assert.equal(current()?.serviceTier, 'fast');
    await command('model', 'basic');
    assert.equal(current()?.serviceTier, null);
    await command('effort', 'ultra');
    await c.telegramRouter.handleCallback(makeCallback('settings:effort:persistent'));
    await c.telegramRouter.handleCallback(makeCallback('settings:tier:fast'));
    assert.equal(current()?.reasoningEffort, 'low');
    assert.equal(current()?.serviceTier, null);
  }, { app });
});

test('service tier changes are blocked while a turn is active', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');
    composition.activeTurns.set('turn-1', { turnId: 'turn-1', scopeId: 'chat-1' } as any);

    await composition.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', 'tier', ['flex']);

    assert.equal(store.getChatSettings('chat-1')?.serviceTier, null);
    assert.match(bot.messages.at(-1) ?? '', /Cannot change service tier while a turn is active/);
  });
});

test('service tier controls are disabled for the MiniMax Codex provider profile', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setActiveProviderProfile('chat-1', 'cliproxyminimax');
    store.setChatSettings('chat-1', 'MiniMax-M2.7', 'high', 'en');

    await composition.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', 'fast', []);
    await composition.telegramRouter.handleCallback(makeCallback('settings:tier:flex'));

    assert.equal(store.getChatSettings('chat-1')?.serviceTier, null);
    assert.match(bot.messages.at(-1) ?? '', /does not support \/fast/);
    assert.match(bot.answers.at(-1) ?? '', /Unsupported action/);
  }, {
    config: {
      codexProviderProfiles: [
        {
          id: 'openai-native',
          displayName: 'OpenAI Codex',
          cliBin: 'codex',
          modelCatalogPath: null,
          modelCatalog: [],
          defaultModel: null,
          capabilities: {
            reasoningEffort: true,
            serviceTier: true,
          },
        },
        {
          id: 'cliproxyminimax',
          displayName: 'CLIProxyAPI MiniMax',
          cliBin: 'codex-via-cliproxy.sh',
          modelCatalogPath: '/tmp/catalog.json',
          modelCatalog: [],
          defaultModel: 'MiniMax-M2.7',
          capabilities: {
            reasoningEffort: true,
            serviceTier: false,
          },
        },
      ],
      codexDefaultProviderProfileId: 'openai-native',
    },
  });
});

test('gemini /mode accepts yolo and persists it as the next approval mode', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatSettings('chat-1', 'gemini-2.5-pro', 'medium', 'en');

    await composition.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', 'mode', ['yolo']);

    assert.equal(store.getChatSettings('chat-1')?.geminiApprovalMode, 'yolo');
    assert.match(bot.messages.at(-1) ?? '', /Mode: YOLO/);
    assert.match(bot.messages.at(-1) ?? '', /Scope: chat-1 \/ root/);
  }, {
    config: {
      bridgeEngine: 'gemini',
      bridgeInstanceId: 'glinux144-gemini',
    },
    app: makeApp({
      capabilities: {
        threads: true,
        reveal: false,
        guidedPlan: 'none',
        approvals: 'none',
        steerActiveTurn: false,
        rateLimits: false,
        reasoningEffort: false,
        serviceTier: false,
        reconnect: false,
      },
    }),
  });
});

test('/provider switches the active codex profile and preserves locale in the new workspace', async () => {
  await withComposition(async (composition, store, bot) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');
    store.setBinding('chat-1', 'thread-openai', '/tmp/demo');

    await composition.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', 'provider', ['cliproxyminimax']);

    assert.equal(store.getActiveProviderProfile('chat-1'), 'cliproxyminimax');
    assert.equal(store.getBinding('chat-1'), null);
    assert.equal(store.getChatSettings('chat-1')?.locale, 'en');
    assert.match(bot.messages.at(-1) ?? '', /Switched provider profile to: CLIProxyAPI MiniMax \(cliproxyminimax\)/);
    assert.match(bot.messages.at(-1) ?? '', /next message will start a new thread/i);
  }, {
    config: {
      codexProviderProfiles: [
        {
          id: 'openai-native',
          displayName: 'OpenAI Codex',
          cliBin: 'codex',
          modelCatalogPath: null,
          modelCatalog: [],
          defaultModel: null,
          providerLabel: 'openai',
        },
        {
          id: 'cliproxyminimax',
          displayName: 'CLIProxyAPI MiniMax',
          cliBin: 'codex-via-cliproxy.sh',
          modelCatalogPath: '/tmp/catalog.json',
          modelCatalog: [],
          defaultModel: 'MiniMax-M2.7',
          providerLabel: 'cliproxyminimax',
          backendBaseUrl: 'http://127.0.0.1:8320/api/provider/minimax-codex/v1',
          modelCatalogMode: 'overlay-only',
        },
      ],
      codexDefaultProviderProfileId: 'openai-native',
    },
  });
});

test('/provider refuses to switch while the current scope still has queued work', async () => {
  await withComposition(async (composition, store, bot) => {
    store.saveQueuedTurnInput({
      queueId: 'queue-1',
      scopeId: 'chat-1',
      chatId: 'chat-1',
      threadId: 'thread-openai',
      input: [{ type: 'text', text: 'follow up' }],
      sourceSummary: 'follow up',
      telegramMessageId: 10,
      status: 'queued',
      createdAt: 1,
      updatedAt: 1,
    });

    await composition.telegramRouter.handleCommand({ scopeId: 'chat-1' } as any, 'en', 'provider', ['cliproxyminimax']);

    assert.equal(store.getActiveProviderProfile('chat-1'), 'openai-native');
    assert.match(bot.messages.at(-1) ?? '', /Finish pending work in this chat before switching provider/);
    assert.match(bot.messages.at(-1) ?? '', /Queued messages are still waiting/);
  }, {
    config: {
      codexProviderProfiles: [
        {
          id: 'openai-native',
          displayName: 'OpenAI Codex',
          cliBin: 'codex',
          modelCatalogPath: null,
          modelCatalog: [],
          defaultModel: null,
        },
        {
          id: 'cliproxyminimax',
          displayName: 'CLIProxyAPI MiniMax',
          cliBin: 'codex-via-cliproxy.sh',
          modelCatalogPath: '/tmp/catalog.json',
          modelCatalog: [],
          defaultModel: 'MiniMax-M2.7',
        },
      ],
      codexDefaultProviderProfileId: 'openai-native',
    },
  });
});
