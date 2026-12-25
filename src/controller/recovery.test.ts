import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AppConfig } from '../config.js';
import { createEngineProvider } from '../engine/factory.js';
import type { TelegramGateway } from '../telegram/gateway.js';
import { Logger } from '../logger.js';
import { BridgeStore } from '../store/database.js';
import { createBridgeComposition } from './composition.js';
import { BridgeController } from './controller.js';
import type { GuidedPlanSession } from '../types.js';

function withController(run: (
  controller: BridgeController,
  store: BridgeStore,
  bot: ReturnType<typeof makeBot>,
  app: ReturnType<typeof makeApp>,
  tempDir: string,
) => Promise<void>): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-codex-recovery-'));
  const store = new BridgeStore(path.join(tempDir, 'bridge.sqlite'));
  const bot = makeBot();
  const app = makeApp(tempDir);
  const controller = new BridgeController(
    makeConfig(tempDir),
    store,
    new Logger('error', path.join(tempDir, 'bridge.log')),
    bot as any,
    app as any,
  );
  return Promise.resolve(run(controller, store, bot, app, tempDir)).finally(async () => {
    await controller.stop();
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
}

function makeConfig(tempDir: string): AppConfig {
  return {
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
      capabilities: {
        reasoningEffort: true,
        serviceTier: true,
      },
    }, {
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
    defaultCwd: tempDir,
    defaultApprovalPolicy: 'on-request',
    defaultSandboxMode: 'workspace-write',
    telegramPollIntervalMs: 1000,
    telegramPreviewThrottleMs: 50,
    threadListLimit: 10,
    statusPath: path.join(tempDir, 'status.json'),
    logPath: path.join(tempDir, 'bridge.log'),
    lockPath: path.join(tempDir, 'bridge.lock'),
  };
}

function makeBot() {
  let nextMessageId = 100;
  return {
    htmlMessages: [] as Array<{ chatId: string; text: string; keyboard: unknown }>,
    messages: [] as Array<{ chatId: string; text: string; keyboard: unknown }>,
    typings: [] as Array<{ chatId: string; topicId: number | null | undefined }>,
    on() {},
    async sendHtmlMessage(chatId: string, text: string, keyboard?: unknown) {
      this.htmlMessages.push({ chatId, text, keyboard: keyboard ?? null });
      nextMessageId += 1;
      return nextMessageId;
    },
    async sendMessage(chatId: string, text: string, keyboard?: unknown) {
      this.messages.push({ chatId, text, keyboard: keyboard ?? null });
      nextMessageId += 1;
      return nextMessageId;
    },
    async editHtmlMessage() {},
    async editMessage() {},
    async clearMessageInlineKeyboard() {},
    async deleteMessage() {},
    async sendTypingInThread(chatId: string, topicId?: number | null) {
      this.typings.push({ chatId, topicId });
    },
    async sendMessageDraft() {},
    async start() {},
    stop() {},
    username: 'bot',
  };
}

function makeApp(tempDir: string) {
  return {
    startTurnCalls: [] as any[],
    on() {},
    async start() {},
    async stop() {},
    isConnected() {
      return true;
    },
    getUserAgent() {
      return 'test-agent';
    },
    async resumeThread({ threadId }: { threadId: string }) {
      return {
        thread: {
          threadId,
          name: 'Recovered thread',
          preview: 'Recovered preview',
          cwd: tempDir,
          modelProvider: 'openai',
          status: 'idle',
          updatedAt: Math.floor(Date.now() / 1000),
        },
        model: 'gpt-5',
        modelProvider: 'openai',
        reasoningEffort: 'medium',
        serviceTier: null,
        cwd: tempDir,
      };
    },
    async startTurn(options: any) {
      this.startTurnCalls.push(options);
      return { id: `turn-${this.startTurnCalls.length}`, status: 'running' };
    },
  };
}

function makePlanSession(): GuidedPlanSession {
  return {
    sessionId: 'aa11bb22',
    chatId: 'chat-1',
    threadId: 'thread-1',
    sourceTurnId: 'turn-plan',
    executionTurnId: null,
    state: 'awaiting_plan_confirmation',
    confirmationRequired: true,
    confirmedPlanVersion: null,
    latestPlanVersion: 2,
    currentPromptId: 'prompt-1',
    currentApprovalId: null,
    queueDepth: 0,
    lastPlanMessageId: null,
    lastPromptMessageId: null,
    lastApprovalMessageId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    resolvedAt: null,
  };
}

test('controller.start restores plan confirmation prompts after restart', async () => {
  await withController(async (controller, store, bot) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');
    store.savePlanSession(makePlanSession());

    await controller.start();

    assert.match(bot.htmlMessages[0]?.text ?? '', /Review this plan/);
    assert.equal(store.getPlanSession('aa11bb22')?.lastPromptMessageId !== null, true);
  });
});

for (const engine of ['claude', 'gemini'] as const) {
  test(engine + ' CLI init persists the owning topic, queued work and workspace across restart', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-session-'));
    const config: AppConfig = { ...makeConfig(dir), bridgeEngine: engine };
    const cwd = path.join(dir, 'another project');
    const scopeId = '-100::15';
    const sessionId = '8bf0b08e-df70-4c49-ab8c-f32c21642db4';
    const logger = new Logger('error', config.logPath);
    const runs: Array<{ cwd: string; resumeSessionId: string | null; prompt: string }> = [];
    let sendLine: (line: string) => void = () => assert.fail('CLI has not started');
    const open = () => {
      const store = new BridgeStore(config.storePath);
      const app = createEngineProvider(config, logger);
      (app as any).client.run = (options: typeof runs[number], callbacks: { onStdoutLine: typeof sendLine }) => {
        runs.push(options);
        sendLine = callbacks.onStdoutLine;
        return { cancel() {} };
      };
      const bridge = createBridgeComposition(config, store, logger, makeBot() as unknown as TelegramGateway, app);
      const events: Promise<void>[] = [];
      app.on('notification', event => events.push(bridge.codexRouter.handleNotification(event)));
      const close = async () => {
        await Promise.all(events);
        await bridge.turnLifecycle.abandonAllTurns();
        bridge.turnGuidance.stop();
        await app.stop();
        store.close();
      };
      return { bridge, store, events, close };
    };
    let instance = open();
    t.after(async () => {
      await instance.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { bridge, store, events } = instance;
    const binding = await bridge.sessions.createBinding(scopeId, cwd);
    const local = binding.threadId;
    store.setBinding('-100::16', 'unrelated', dir);
    store.setChatSettings(scopeId, 'chosen-model', null, 'en');
    store.cacheThreadList(scopeId, [{
      threadId: local, cwd, name: null, status: 'idle', preview: '', modelProvider: engine, updatedAt: 1,
    }]);
    store.setThreadNameOverride(scopeId, local, 'Keep my name');
    await bridge.turnExecution.startIncomingTurn(scopeId, '-100', 'supergroup', 15, binding, [
      { type: 'text', text: 'first', text_elements: [] },
    ]);
    const active = bridge.activeTurns.findByScope(scopeId)!;
    const queue = (text: string) => bridge.turnQueue.enqueuePreparedTurnInput({
      scopeId, chatId: '-100', threadId: active.threadId, sourceSummary: text,
      input: [{ type: 'text', text, text_elements: [] }],
    }, 'en');
    const before = await queue('queued before init');
    const init = { session_id: sessionId, model: 'resolved-model', ...(engine === 'claude'
      ? { type: 'system', subtype: 'init' } : { type: 'init' }) };
    const stale = () => bridge.codexRouter.handleNotification({
      method: 'sessionConfigured', params: { turnId: active.turnId, threadId: local, session_id: 'wrong-session' },
    });
    store.setBinding(scopeId, 'new-binding', cwd);
    await stale();
    assert.equal(store.getBinding(scopeId)?.threadId, 'new-binding');
    store.setBinding(scopeId, local, cwd);
    assert.equal(store.getQueuedTurnInput(before.queueId)?.threadId, local);
    const staging = bridge.turnQueue.enqueueTurnInput(binding, {
      chatId: '-100', topicId: 15, mediaGroupId: null, scopeId, chatType: 'supergroup',
      userId: 'user-1', text: 'queued during init', messageId: 17, attachments: [],
      entities: [], replyToBot: false, languageCode: 'en',
    }, 'en');
    sendLine(JSON.stringify(init));
    const during = await staging;
    await Promise.all(events);
    await stale();
    const after = await queue('queued after init');
    assert.equal(active.threadId, sessionId);
    assert.equal(store.getBinding(scopeId)?.threadId, sessionId);
    assert.equal(store.getBinding('-100::16')?.threadId, 'unrelated');
    assert.equal(store.getCachedThread(scopeId, 1)?.threadId, sessionId);
    assert.equal(store.getThreadNameOverride(scopeId, sessionId), 'Keep my name');
    assert.equal(store.getChatSettings(scopeId)?.model, 'chosen-model');
    assert.equal(store.getQueuedTurnInput(before.queueId)?.threadId, sessionId);
    assert.equal(store.getQueuedTurnInput(during.queueId)?.threadId, sessionId);
    assert.equal(store.getQueuedTurnInput(after.queueId)?.threadId, sessionId);
    assert.equal(bridge.attachedThreads.has(store.getActiveProviderProfile(scopeId), sessionId), true);
    assert.equal(runs[0]?.resumeSessionId, null);

    await instance.close();
    instance = open();
    await instance.bridge.turnQueue.recoverQueuedTurns();
    assert.equal(runs.length, 2);
    assert.equal(runs[1]?.resumeSessionId, sessionId);
    assert.equal(runs[1]?.cwd, cwd);
    assert.equal(runs[1]?.prompt, 'queued before init');
  });
}

test('controller.start automatically resumes queued inputs when nothing blocks them', async () => {
  await withController(async (controller, store, _bot, app, tempDir) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');
    store.setChatServiceTier('chat-1', 'fast');
    store.setBinding('chat-1', 'thread-1', tempDir);
    store.saveQueuedTurnInput({
      queueId: 'queue-1',
      scopeId: 'chat-1',
      chatId: 'chat-1',
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Resume me', text_elements: [] }],
      sourceSummary: 'Resume me',
      telegramMessageId: null,
      status: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    await controller.start();

    assert.equal(app.startTurnCalls.length, 1);
    assert.equal(app.startTurnCalls[0]?.input?.[0]?.text, 'Resume me');
    assert.equal(app.startTurnCalls[0]?.serviceTier, 'fast');
    assert.equal(store.getQueuedTurnInput('queue-1')?.status, 'processing');
  });
});

test('controller.start requeues interrupted processing inputs before resuming them', async () => {
  await withController(async (controller, store, _bot, app, tempDir) => {
    store.setChatSettings('chat-1', 'gpt-5', 'medium', 'en');
    store.setBinding('chat-1', 'thread-1', tempDir);
    store.saveQueuedTurnInput({
      queueId: 'queue-stuck',
      scopeId: 'chat-1',
      chatId: 'chat-1',
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Resume stuck item', text_elements: [] }],
      sourceSummary: 'Resume stuck item',
      telegramMessageId: null,
      status: 'processing',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    await controller.start();

    assert.equal(app.startTurnCalls.length, 1);
    assert.equal(app.startTurnCalls[0]?.input?.[0]?.text, 'Resume stuck item');
    assert.equal(store.getQueuedTurnInput('queue-stuck')?.status, 'processing');
  });
});

test('controller.start omits unsupported service tier when the active profile disables it', async () => {
  await withController(async (controller, store, _bot, app, tempDir) => {
    store.setActiveProviderProfile('chat-1', 'cliproxyminimax');
    store.setChatSettings('chat-1', 'MiniMax-M2.7', 'high', 'en');
    store.setChatServiceTier('chat-1', 'fast');
    store.setBinding('chat-1', 'thread-1', tempDir);
    store.saveQueuedTurnInput({
      queueId: 'queue-minimax',
      scopeId: 'chat-1',
      chatId: 'chat-1',
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Resume minimax', text_elements: [] }],
      sourceSummary: 'Resume minimax',
      telegramMessageId: null,
      status: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    await controller.start();

    assert.equal(app.startTurnCalls.length, 1);
    assert.equal(app.startTurnCalls[0]?.serviceTier, null);
    assert.equal(app.startTurnCalls[0]?.effort, 'high');
  });
});
