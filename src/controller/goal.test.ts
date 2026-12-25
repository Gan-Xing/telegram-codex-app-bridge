import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AppConfig } from '../config.js';
import { Logger } from '../logger.js';
import { BridgeStore } from '../store/database.js';
import type { TelegramCallbackEvent, TelegramTextEvent } from '../telegram/gateway.js';
import type { AppThread, ThreadGoal, ThreadSessionState } from '../types.js';
import { createBridgeComposition } from './composition.js';

function withComposition(run: (
  composition: ReturnType<typeof createBridgeComposition>,
  store: BridgeStore,
  bot: ReturnType<typeof makeBot>,
  app: ReturnType<typeof makeApp>,
  tempDir: string,
) => Promise<void>): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-codex-goal-'));
  const store = new BridgeStore(path.join(tempDir, 'bridge.sqlite'));
  const bot = makeBot();
  const app = makeApp(tempDir);
  const composition = createBridgeComposition(
    makeConfig(tempDir),
    store,
    new Logger('error', path.join(tempDir, 'bridge.log')),
    bot as any,
    app as any,
  );
  return Promise.resolve(run(composition, store, bot, app, tempDir)).finally(async () => {
    await composition.turnLifecycle.abandonAllTurns();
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
    }],
    codexDefaultProviderProfileId: 'openai-native',
    geminiCliBin: 'gemini',
    geminiDefaultModel: 'gemini-3-pro-preview',
    geminiModelAllowlist: ['gemini-3-pro-preview'],
    geminiIncludeDirectories: [],
    geminiHeadlessTimeoutMs: 300_000,
    claudeCliBin: 'claude',
    claudeDefaultModel: null,
    claudeModelAllowlist: [],
    claudeIncludeDirectories: [],
    claudeAllowedTools: [],
    claudePermissionMode: 'default',
    claudeHeadlessTimeoutMs: 300_000,
    opencodeCliBin: 'opencode',
    opencodeDefaultModel: null,
    opencodeDefaultAgent: null,
    opencodeServerHostname: '127.0.0.1',
    opencodeServerPort: null,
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
    messages: [] as Array<{ chatId: string; text: string; keyboard: unknown }>,
    htmlMessages: [] as Array<{ chatId: string; text: string; keyboard: any }>,
    edits: [] as Array<{ chatId: string; messageId: number; text: string; keyboard: any }>,
    answered: [] as string[],
    async sendMessage(chatId: string, text: string, keyboard?: unknown) {
      this.messages.push({ chatId, text, keyboard: keyboard ?? null });
      nextMessageId += 1;
      return nextMessageId;
    },
    async sendHtmlMessage(chatId: string, text: string, keyboard?: unknown) {
      this.htmlMessages.push({ chatId, text, keyboard: keyboard ?? null });
      nextMessageId += 1;
      return nextMessageId;
    },
    async editHtmlMessage(chatId: string, messageId: number, text: string, keyboard?: unknown) {
      this.edits.push({ chatId, messageId, text, keyboard: keyboard ?? null });
    },
    async editMessage(chatId: string, messageId: number, text: string, keyboard?: unknown) {
      this.edits.push({ chatId, messageId, text, keyboard: keyboard ?? null });
    },
    async deleteMessage() {},
    async clearMessageInlineKeyboard() {},
    async sendTypingInThread() {},
    async sendMessageDraft() {},
    async answerCallback(_id: string, text: string) {
      this.answered.push(text);
    },
    async start() {},
    stop() {},
    username: 'bot',
  };
}

function makeThread(threadId: string, cwd: string): AppThread {
  return {
    threadId,
    name: 'Goal thread',
    preview: 'Goal preview',
    cwd,
    modelProvider: 'openai',
    status: 'idle',
    updatedAt: Math.floor(Date.now() / 1000),
  };
}

function makeSession(threadId: string, cwd: string): ThreadSessionState {
  return {
    thread: makeThread(threadId, cwd),
    model: 'gpt-5',
    modelProvider: 'openai',
    reasoningEffort: 'medium',
    serviceTier: null,
    cwd,
  };
}

function makeGoal(threadId: string, objective: string, status: ThreadGoal['status'] = 'active'): ThreadGoal {
  return {
    threadId,
    objective,
    status,
    tokenBudget: 10_000,
    tokensUsed: 42,
    timeUsedSeconds: 90,
    createdAt: '2026-07-09T00:00:00.000Z',
    updatedAt: '2026-07-09T00:01:00.000Z',
  };
}

function makeApp(tempDir: string) {
  let currentGoal: ThreadGoal | null = null;
  return {
    capabilities: {
      threads: true,
      reveal: true,
      goals: true,
      guidedPlan: 'full',
      approvals: 'full',
      steerActiveTurn: true,
      rateLimits: true,
      reasoningEffort: true,
      serviceTier: true,
      reconnect: true,
    },
    startThreadCalls: 0,
    getGoalCalls: [] as any[],
    setGoalCalls: [] as any[],
    clearGoalCalls: [] as any[],
    async startThread() {
      this.startThreadCalls += 1;
      return makeSession(`thread-${this.startThreadCalls}`, tempDir);
    },
    async resumeThread({ threadId }: { threadId: string }) {
      return makeSession(threadId, tempDir);
    },
    async readThread(threadId: string) {
      return makeThread(threadId, tempDir);
    },
    async listModels() {
      return [];
    },
    async getGoal({ threadId }: { threadId: string }) {
      this.getGoalCalls.push({ threadId });
      return currentGoal?.threadId === threadId ? currentGoal : null;
    },
    async setGoal(input: { threadId: string; objective?: string | null; status?: ThreadGoal['status'] | null }) {
      this.setGoalCalls.push(input);
      currentGoal = makeGoal(input.threadId, input.objective ?? currentGoal?.objective ?? 'Existing objective', input.status ?? currentGoal?.status ?? 'active');
      return currentGoal;
    },
    async clearGoal(input: { threadId: string }) {
      this.clearGoalCalls.push(input);
      currentGoal = null;
      return true;
    },
    async startTurn() {
      return { id: 'turn-1', status: 'running' };
    },
    async steerTurn() {
      return { turnId: 'turn-1' };
    },
    async interruptTurn() {},
    async respond() {},
    async respondError() {},
    async revealThread() {},
    isConnected() {
      return true;
    },
    getUserAgent() {
      return 'test-agent';
    },
  };
}

function makeTextEvent(text: string): TelegramTextEvent {
  return {
    chatId: 'chat-1',
    topicId: null,
    mediaGroupId: null,
    scopeId: 'chat-1',
    chatType: 'private',
    userId: 'user-1',
    text,
    messageId: 1,
    attachments: [],
    entities: [],
    replyToBot: false,
    languageCode: 'en',
  };
}

function makeCallbackEvent(data: string, messageId: number): TelegramCallbackEvent {
  return {
    chatId: 'chat-1',
    topicId: null,
    scopeId: 'chat-1',
    userId: 'user-1',
    data,
    callbackQueryId: 'cb-1',
    messageId,
    languageCode: 'en',
  };
}

test('/goal <objective> creates a thread when needed and renders a native goal card', async () => {
  await withComposition(async (composition, store, bot, app) => {
    await composition.telegramRouter.handleText(makeTextEvent('/goal Ship the bridge and keep tests green'));

    assert.equal(app.startThreadCalls, 1);
    assert.equal(app.setGoalCalls[0]?.objective, 'Ship the bridge and keep tests green');
    assert.equal(app.setGoalCalls[0]?.status, 'active');
    assert.match(bot.htmlMessages[0]?.text ?? '', /<b>Goal<\/b>/);
    assert.match(bot.htmlMessages[0]?.text ?? '', /Ship the bridge and keep tests green/);
    assert.equal(store.getBinding('chat-1')?.threadId, 'thread-1');
    assert.equal(store.getGoalCard('chat-1', 'openai-native', 'thread-1')?.messageId, 101);
  });
});

test('/goal pause updates the current goal status', async () => {
  await withComposition(async (composition, store, _bot, app, tempDir) => {
    store.setBinding('chat-1', 'thread-1', tempDir);

    await composition.telegramRouter.handleText(makeTextEvent('/goal Build goal support'));
    await composition.telegramRouter.handleText(makeTextEvent('/goal pause'));

    assert.equal(app.setGoalCalls.at(-1)?.status, 'paused');
  });
});

test('/goal shows, edits, resumes, and clears the current upstream goal', async () => {
  await withComposition(async (composition, store, bot, app, tempDir) => {
    store.setBinding('chat-1', 'thread-1', tempDir);
    await composition.telegramRouter.handleText(makeTextEvent('/goal Build goal support'));

    await composition.telegramRouter.handleText(makeTextEvent('/goal'));
    assert.deepEqual(app.getGoalCalls.at(-1), { threadId: 'thread-1' });
    assert.match(bot.edits.at(-1)?.text ?? '', /Build goal support/);

    await composition.telegramRouter.handleText(makeTextEvent('/goal edit Build better goal support'));
    assert.equal(app.setGoalCalls.at(-1)?.objective, 'Build better goal support');

    await composition.telegramRouter.handleText(makeTextEvent('/goal resume'));
    assert.equal(app.setGoalCalls.at(-1)?.status, 'active');

    await composition.telegramRouter.handleText(makeTextEvent('/goal clear'));
    assert.deepEqual(app.clearGoalCalls.at(-1), { scopeId: 'chat-1', threadId: 'thread-1' });
    assert.equal(store.getGoalCard('chat-1', 'openai-native', 'thread-1'), null);
  });
});

test('/goal validates empty and oversized objectives before calling Codex', async () => {
  await withComposition(async (composition, _store, bot, app) => {
    await composition.telegramRouter.handleText(makeTextEvent('/goal edit'));
    await composition.telegramRouter.handleText(makeTextEvent(`/goal ${'x'.repeat(4001)}`));

    assert.match(bot.messages.at(-2)?.text ?? '', /cannot be empty/i);
    assert.match(bot.messages.at(-1)?.text ?? '', /too long/i);
    assert.equal(app.setGoalCalls.length, 0);
  });
});

test('goal callback clears the upstream goal and retires the card', async () => {
  await withComposition(async (composition, store, bot, app, tempDir) => {
    store.setBinding('chat-1', 'thread-1', tempDir);
    await composition.telegramRouter.handleText(makeTextEvent('/goal Build goal support'));
    const cardMessageId = bot.htmlMessages.length + 100;
    const callback = bot.htmlMessages[0]?.keyboard?.[1]?.[1]?.callback_data;

    await composition.telegramRouter.handleCallback(makeCallbackEvent(callback, cardMessageId));

    assert.deepEqual(app.clearGoalCalls, [{ scopeId: 'chat-1', threadId: 'thread-1' }]);
    assert.equal(bot.answered.at(-1), 'Goal cleared');
    assert.equal(store.getGoalCard('chat-1', 'openai-native', 'thread-1'), null);
    assert.match(bot.edits.at(-1)?.text ?? '', /Goal cleared/);
  });
});

test('thread goal notifications edit cached goal cards', async () => {
  await withComposition(async (composition, store, bot, _app, tempDir) => {
    store.setBinding('chat-1', 'thread-1', tempDir);
    await composition.telegramRouter.handleText(makeTextEvent('/goal Build goal support'));

    await composition.codexRouter.handleNotification({
      method: 'thread/goal/updated',
      params: {
        profileId: 'openai-native',
        goal: makeGoal('thread-1', 'Updated by Codex', 'blocked'),
      },
    });

    assert.match(bot.edits.at(-1)?.text ?? '', /Updated by Codex/);
    assert.match(bot.edits.at(-1)?.text ?? '', /blocked/);
  });
});

test('thread goal cleared notifications retire cached goal cards', async () => {
  await withComposition(async (composition, store, bot, _app, tempDir) => {
    store.setBinding('chat-1', 'thread-1', tempDir);
    await composition.telegramRouter.handleText(makeTextEvent('/goal Build goal support'));

    await composition.codexRouter.handleNotification({
      method: 'thread/goal/cleared',
      params: {
        profileId: 'openai-native',
        threadId: 'thread-1',
      },
    });

    assert.match(bot.edits.at(-1)?.text ?? '', /Goal cleared/);
    assert.equal(store.getGoalCard('chat-1', 'openai-native', 'thread-1'), null);
  });
});

test('/goal reports unsupported providers clearly', async () => {
  await withComposition(async (composition, _store, bot, app) => {
    app.capabilities.goals = false;

    await composition.telegramRouter.handleText(makeTextEvent('/goal Build goal support'));

    assert.match(bot.messages.at(-1)?.text ?? '', /only available for Codex/i);
  });
});
