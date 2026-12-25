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
    composition.approvalsAndInputs.stop();
    composition.turnGuidance.stop();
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
    goalSettings: [] as any[],
    interruptCalls: [] as string[][],
    responses: [] as Array<{ id: string; result: unknown }>,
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
    async configureGoal(settings: unknown) {
      this.goalSettings.push(settings);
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
    async interruptTurn(threadId: string, turnId: string, scopeId: string) {
      this.interruptCalls.push([threadId, turnId, scopeId]);
    },
    async respond(id: string, result: unknown) {
      this.responses.push({ id, result });
    },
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

test('/goal edit preserves formatting and does not create or reactivate work', async () => {
  await withComposition(async (c, store, bot, app, tempDir) => {
    store.setBinding('chat-1', 'thread-1', tempDir);
    const send = (text: string) => c.telegramRouter.handleText(makeTextEvent(text));
    await send('/goal edit Missing');
    assert.match(bot.messages.at(-1)?.text ?? '', /No goal/);
    assert.equal(app.setGoalCalls.length, 0);
    await send('/goal Build');
    await send('/goal pause');
    const objective = 'Update:\n  * read "file  with spaces"\n  * test';
    await send(`/goal edit\n${objective}`);
    assert.deepEqual(app.setGoalCalls.at(-1), { scopeId: 'chat-1', threadId: 'thread-1', objective });
    assert.equal(app.goalSettings.length, 1);
    assert.equal(store.getGoalCard('chat-1', 'openai-native', 'thread-1')?.status, 'paused');
    await c.codexRouter.handleNotification(goalTurn('unexpected'));
    assert.equal(c.activeTurns.count(), 0);
  });
});

test('/goal pause updates the current goal status', async () => {
  await withComposition(async (composition, store, _bot, app, tempDir) => {
    store.setBinding('chat-1', 'thread-1', tempDir);

    await composition.telegramRouter.handleText(makeTextEvent('/goal Build goal support'));
    await composition.telegramRouter.handleText(makeTextEvent('/goal pause'));

    assert.equal(app.setGoalCalls.at(-1)?.status, 'paused');
    assert.equal(app.goalSettings.length, 1);
    assert.ok(!('tokenBudget' in app.setGoalCalls.at(-1)));
  });
});

function goalTurn(id: string, profileId = 'openai-native', threadId = 'thread-1') {
  return { method: 'turn/started', params: { threadId, profileId, turn: { id, status: 'inProgress' } } };
}

function permissionRequest(id: string, permissions: unknown) {
  return {
    id, method: 'item/permissions/requestApproval',
    params: {
      threadId: 'thread-1', turnId: 'native', profileId: 'openai-native', itemId: 'item-1',
      startedAtMs: Date.now(), cwd: '/tmp', permissions,
    },
  };
}

test('MCP progress updates a live goal status without exposing tool arguments or results', async () => {
  await withComposition(async (c, _store, bot) => {
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    await c.codexRouter.handleNotification(goalTurn('native'));
    const params = { turnId: 'native', threadId: 'thread-1', profileId: 'openai-native' };
    const item = { type: 'mcpToolCall', id: 'call', server: 'local', tool: 'check', arguments: { key: 'hidden' }, result: 'hidden' };
    const notify = (method: string, data: object) =>
      c.codexRouter.handleNotification({ method, params: { ...params, ...data } });
    await notify('item/started', { item });
    await notify('item/mcpToolCall/progress', { itemId: 'call', message: 'Step 1\nof 2' });
    assert.match(bot.edits.at(-1)?.text ?? '', /MCP: local\/check\nStep 1 of 2/);
    await notify('item/completed', { item });
    await notify('item/mcpToolCall/progress', { itemId: 'call', message: 'late' });
    assert.doesNotMatch(bot.edits.at(-1)?.text ?? '', /MCP|late/);
    assert.ok(!JSON.stringify(bot.edits).includes('hidden'));
  });
});

test('a declined command is not reported as executed', async () => {
  await withComposition(async (c, _store, bot) => {
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    await c.codexRouter.handleNotification(goalTurn('native'));
    const params = { threadId: 'thread-1', turnId: 'native', profileId: 'openai-native' };
    const item = { type: 'commandExecution', command: 'pwd', id: 'cmd' };
    await c.codexRouter.handleNotification({ method: 'item/started', params: { ...params, item } });
    await c.codexRouter.handleNotification({
      method: 'item/completed', params: { ...params, item: { ...item, status: 'declined' } },
    });
    await c.codexRouter.handleNotification({ method: 'turn/completed', params: { ...params, status: 'interrupted' } });
    assert.ok(bot.edits.some(edit => edit.text.includes('Declined: $ pwd')));
    assert.ok(!bot.edits.some(edit => edit.text.includes('Ran 1 command')));
  });
});

test('goal permission cards show exact paths and only grant once for the current turn', async () => {
  await withComposition(async (c, store, bot, app) => {
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    await c.codexRouter.handleNotification(goalTurn('native'));
    const permissions = {
      network: { enabled: true },
      fileSystem: { entries: [{ access: 'read', path: { type: 'path', path: '/tmp/report' } }] },
    };
    await c.codexRouter.handleServerRequest(permissionRequest('perm-1', permissions));
    const approval = store.listPendingApprovals('chat-1')[0]!;
    assert.equal(approval.kind, 'permissions');
    const message = bot.messages.find(({ text }) => text.includes('/tmp/report'))!;
    assert.match(message.text, /network: enabled/);
    assert.ok(!JSON.stringify(message.keyboard).includes(':session'));
    const press = (action: string, id = approval.messageId!) =>
      c.telegramRouter.handleCallback(makeCallbackEvent(`approval:${approval.localId}:${action}`, id));
    await press('session');
    await press('accept', 42);
    assert.equal(app.responses.length, 0);
    await press('accept');
    await press('accept');
    assert.deepEqual(app.responses, [{ id: 'perm-1', result: { permissions, scope: 'turn' } }]);
    assert.equal(store.countPendingApprovals(), 0);
    assert.equal(c.activeTurns.get('native')?.pendingApprovalKinds.size, 0);
  });
});

test('cross-profile, unknown, oversized, rejected and draft-only permission requests fail closed', async () => {
  await withComposition(async (c, store, _bot, app) => {
    const permissions = { fileSystem: { write: ['/tmp/output'] } };
    const request = (id: string, value: unknown = permissions) =>
      c.codexRouter.handleServerRequest(permissionRequest(id, value));
    await request('unbound');
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    await c.codexRouter.handleNotification(goalTurn('native'));
    const other = permissionRequest('other', permissions);
    other.params.profileId = 'other-profile';
    await c.codexRouter.handleServerRequest(other);
    await request('special', { fileSystem: { entries: [{ access: 'write', path: { type: 'special' } }] } });
    await request('invisible', { fileSystem: { write: ['/tmp/\u202etxt'] } });
    await request('unknown', { network: { enabled: true }, extra: true });
    await request('large', { fileSystem: { read: ['/tmp/' + 'a'.repeat(3000)] } });
    await request('deny');
    const card = store.listPendingApprovals('chat-1')[0]!;
    await c.telegramRouter.handleCallback(makeCallbackEvent(`approval:${card.localId}:deny`, card.messageId!));
    c.activeTurns.get('native')!.guidedPlanDraftOnly = true;
    await request('draft');
    assert.equal(store.countPendingApprovals(), 0);
    assert.equal(app.responses.length, 8);
    for (const response of app.responses) assert.deepEqual(response.result, { permissions: {}, scope: 'turn' });
    assert.equal(app.interruptCalls.length, 1);
  });
});

test('automatic denials respect cancel-only command requests', async () => {
  await withComposition(async (c, _store, _bot, app) => {
    const deny = (id: string) => c.codexRouter.handleServerRequest({
      id, method: 'item/commandExecution/requestApproval',
      params: { ...permissionRequest(id, {}).params, command: 'pwd', availableDecisions: ['accept', 'cancel'] },
    });
    await deny('unbound');
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    await c.codexRouter.handleNotification(goalTurn('native'));
    c.activeTurns.get('native')!.guidedPlanDraftOnly = true;
    await deny('draft');
    assert.deepEqual(app.responses, [
      { id: 'unbound', result: { decision: 'cancel' } },
      { id: 'draft', result: { decision: 'cancel' } },
    ]);
  });
});

test('Codex input answers stay on the current live profile and thread, and never ask for secrets', async () => {
  await withComposition(async (c, store, bot, app, tempDir) => {
    let live = true;
    Object.assign(app, { isServerRequestPending: () => live });
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    await c.codexRouter.handleNotification(goalTurn('native'));
    store.setChatCollaborationMode('chat-1', 'plan');
    const ask = (id: string, isSecret: boolean) => c.codexRouter.handleServerRequest({
      id, method: 'item/tool/requestUserInput',
      params: { ...permissionRequest(id, {}).params, questions: [{ id: 'q', question: 'Which?', isSecret }] },
    });
    await ask('secret', true);
    assert.equal(store.listPendingUserInputs().length, 0);
    await ask('normal', false);
    const prompt = store.listPendingUserInputs()[0]!;
    store.setBinding('chat-1', 'new-thread', tempDir);
    await c.telegramRouter.handleText(makeTextEvent('answer for new thread'));
    await c.telegramRouter.handleCallback(makeCallbackEvent(`input:${prompt.localId}:cancel`, prompt.messageId!));
    assert.match(bot.answered.at(-1) ?? '', /does not match/);
    assert.deepEqual(store.getPendingUserInput(prompt.localId)?.answers, {});
    live = false;
    await c.telegramRouter.handleText(makeTextEvent('stale answer'));
    assert.equal(store.listPendingUserInputs().length, 0);
    assert.equal(app.responses.length, 0);
  });
});

test('server resolution closes pending approvals and user questions without a second upstream response', async () => {
  await withComposition(async (c, store, bot, app) => {
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    await c.codexRouter.handleNotification(goalTurn('native'));
    const request = permissionRequest('req-1', {});
    await c.codexRouter.handleServerRequest({
      id: request.id, method: 'item/commandExecution/requestApproval',
      params: { ...request.params, command: 'pwd', availableDecisions: ['accept', 'decline'] },
    });
    const approval = store.listPendingApprovals()[0]!;
    const press = (action: string) =>
      c.telegramRouter.handleCallback(makeCallbackEvent(`approval:${approval.localId}:${action}`, approval.messageId!));
    await press('session');
    assert.equal(app.responses.length, 0);
    const resolve = (requestId: string, threadId = 'thread-1') =>
      c.codexRouter.handleNotification({ method: 'serverRequest/resolved', params: { threadId, requestId } });
    await resolve('req-1', 'other-thread');
    assert.equal(store.countPendingApprovals(), 1);
    await resolve('req-1');
    await press('accept');
    assert.equal(store.countPendingApprovals(), 0);
    assert.match(bot.answered.at(-1) ?? '', /already resolved/);
    store.setChatCollaborationMode('chat-1', 'plan');
    await c.codexRouter.handleServerRequest({
      id: 'req-2', method: 'item/tool/requestUserInput',
      params: { ...request.params, questions: [{ id: 'q', question: 'Which one?', header: 'Question' }] },
    });
    assert.equal(store.listPendingUserInputs().length, 1);
    await resolve('req-2');
    assert.equal(store.listPendingUserInputs().length, 0);
    assert.equal(c.activeTurns.get('native')?.pendingUserInputId, null);
    assert.equal(app.responses.length, 0);
  });
});

test('native goal turns are interruptible even before the set response, including overlapping continuations', async () => {
  await withComposition(async (c, _store, bot, app) => {
    const setGoal = app.setGoal.bind(app);
    const scopeId = '-100123::43';
    const event = { ...makeTextEvent('/goal Ship'), chatId: '-100123', chatType: 'supergroup', topicId: 43, scopeId };
    app.setGoal = async (input) => {
      assert.equal(app.goalSettings[0]?.sandboxMode, 'workspace-write');
      assert.equal(app.goalSettings[0]?.approvalPolicy, 'on-request');
      assert.equal(app.goalSettings[0]?.model, 'gpt-5');
      assert.equal(app.goalSettings[0]?.effort, 'medium');
      await c.codexRouter.handleNotification(goalTurn('native'));
      return setGoal(input);
    };
    await c.goals.handleCommand(event, 'en', ['Ship']);
    const active = c.activeTurns.get('native');
    assert.equal(active?.scopeId, scopeId);
    assert.equal(active?.topicId, 43);
    assert.equal(active?.chatId, '-100123');
    await c.codexRouter.handleNotification(goalTurn('native'));
    assert.equal(c.activeTurns.get('native'), active);
    const finishing = c.codexRouter.handleNotification({
      method: 'turn/completed',
      params: { threadId: 'thread-1', profileId: 'openai-native', turn: { id: 'native', status: 'completed' } },
    });
    await c.codexRouter.handleNotification(goalTurn('continued'));
    assert.equal(c.activeTurns.findByScope(scopeId)?.turnId, 'continued');
    await finishing;
    await c.turnExecution.handleInterruptCommand(scopeId, 'en');
    assert.deepEqual(app.interruptCalls, [['thread-1', 'continued', scopeId]]);
    assert.match(bot.messages.at(-1)?.text ?? '', /Interrupt requested/);
    assert.equal(c.activeTurns.count(), 1);
  });
});

test('unrelated, failed, disconnected and inactive goals cannot claim turns', async () => {
  await withComposition(async (c, store, _bot, app, tempDir) => {
    store.setBinding('chat-1', 'thread-1', tempDir);
    const send = (text: string) => c.telegramRouter.handleText(makeTextEvent(text));
    const setGoal = app.setGoal;
    app.setGoal = async () => { throw new Error('goal unavailable'); };
    await send('/goal A');
    await c.codexRouter.handleNotification(goalTurn('failed'));
    app.setGoal = setGoal;
    await send('/goal A');
    await c.codexRouter.handleNotification(goalTurn('other', 'other-profile'));
    await c.codexRouter.handleNotification(goalTurn('other-thread', 'openai-native', 'thread-2'));
    await send('/goal pause');
    await c.codexRouter.handleNotification(goalTurn('paused'));
    await send('/goal resume');
    await c.codexRouter.handleNotification({ method: 'bridge/profile_disconnected', params: { profileId: 'openai-native' } });
    await send('/goal');
    await c.codexRouter.handleNotification(goalTurn('disconnected'));
    await send('/goal resume');
    store.setBinding('chat-1', 'thread-2', tempDir);
    await c.codexRouter.handleNotification(goalTurn('stale'));
    assert.equal(c.activeTurns.count(), 0);
  });
});

test('a normal turn started on a goal thread keeps its queue registration', async () => {
  await withComposition(async (c, store, _bot, app) => {
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    app.startTurn = async () => {
      await c.codexRouter.handleNotification(goalTurn('queued'));
      assert.equal(c.activeTurns.count(), 0);
      return { id: 'queued', status: 'running' };
    };
    await c.turnExecution.startIncomingTurn('chat-1', 'chat-1', 'private', null,
      store.getBinding('chat-1')!, [], { queuedInputId: 'queue-1' });
    await c.codexRouter.handleNotification(goalTurn('queued'));
    assert.equal(c.activeTurns.get('queued')?.queuedInputId, 'queue-1');
  });
});

test('goal activation cannot bypass plan confirmation or a rejected access update', async () => {
  await withComposition(async (c, _store, bot, app) => {
    await c.telegramRouter.handleText(makeTextEvent('/mode plan'));
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    assert.match(bot.messages.at(-1)?.text ?? '', /mode default/);
    assert.equal(app.startThreadCalls, 0);
    await c.telegramRouter.handleText(makeTextEvent('/mode default'));
    app.configureGoal = async () => { throw new Error('settings rejected'); };
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    assert.equal(app.setGoalCalls.length, 0);
    assert.match(bot.messages.at(-1)?.text ?? '', /settings rejected/);
  });
});

test('callbacks require a current card, binding, profile and message, including legacy data', async () => {
  await withComposition(async (c, store, bot, app, tempDir) => {
    await c.telegramRouter.handleText(makeTextEvent('/goal Ship'));
    const press = (data: string, id = 101) => c.telegramRouter.handleCallback(makeCallbackEvent(data, id));
    await press('goal:clear', 222);
    await press('goal:%:thread-1:clear');
    await press('goal:openai-native:thread-2:clear');
    store.setBinding('chat-1', 'thread-2', tempDir);
    await press('goal:openai-native:thread-1:clear');
    await press('goal:clear');
    store.setBinding('chat-1', 'thread-1', tempDir);
    store.setActiveProviderProfile('chat-1', 'other');
    await press('goal:clear');
    store.setActiveProviderProfile('chat-1', 'openai-native');
    await press('goal:openai-native:thread-1:pause');
    assert.equal(app.setGoalCalls.at(-1).status, 'paused');
    assert.equal(app.clearGoalCalls.length, 0);
    app.clearGoal = async () => false;
    await press('goal:clear');
    assert.match(bot.answered.at(-1) ?? '', /No goal/);
    await press('goal:clear');
    assert.match(bot.answered.at(-1) ?? '', /does not match/);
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

test('an RPC and its matching goal notification edit only once, and only a missing card is replaced', async () => {
  await withComposition(async (c, store, bot, app) => {
    const send = (text: string) => c.telegramRouter.handleText(makeTextEvent(text));
    const set = app.setGoal.bind(app);
    const notify = (goal: ThreadGoal) => c.codexRouter.handleNotification({
      method: 'thread/goal/updated', params: { profileId: 'openai-native', goal },
    });
    app.setGoal = async input => {
      const goal = await set(input);
      await notify(goal);
      return goal;
    };
    await send('/goal Ship');
    await send('/goal pause');
    await notify(makeGoal('thread-1', 'Ship', 'paused'));
    assert.equal(bot.edits.length, 1);
    assert.equal(bot.htmlMessages.length, 1);
    bot.editHtmlMessage = async () => { throw new Error('temporary failure'); };
    await send('/goal');
    assert.equal(bot.htmlMessages.length, 1);
    bot.editHtmlMessage = async () => { throw new Error('message to edit not found'); };
    await send('/goal');
    assert.equal(bot.htmlMessages.length, 2);
    assert.notEqual(store.getGoalCard('chat-1', 'openai-native', 'thread-1')?.messageId, 101);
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
        goal: { ...makeGoal('thread-1', 'Updated by Codex', 'blocked'), updatedAt: 1700000000, tokenBudget: null },
      },
    });

    assert.match(bot.edits.at(-1)?.text ?? '', /Updated by Codex/);
    assert.match(bot.edits.at(-1)?.text ?? '', /blocked/);
    const card = store.getGoalCard('chat-1', 'openai-native', 'thread-1');
    assert.equal(card?.updatedAt, '2023-11-14T22:13:20.000Z');
    assert.equal(card?.tokenBudget, null);
    await composition.codexRouter.handleNotification(goalTurn('inactive'));
    assert.equal(composition.activeTurns.count(), 0);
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
