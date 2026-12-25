import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { CodexAppClient, mergeModelCatalog } from './client.js';
import { Logger } from '../logger.js';
import type { ModelInfo } from '../types.js';

test('mergeModelCatalog prepends overlay models and lets overlay defaults win', () => {
  const baseModels: ModelInfo[] = [
    {
      id: 'gpt-5.4',
      model: 'gpt-5.4',
      displayName: 'gpt-5.4',
      description: 'Base default',
      isDefault: true,
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'medium',
    },
  ];
  const overlayModels: ModelInfo[] = [
    {
      id: 'MiniMax-M2.7',
      model: 'MiniMax-M2.7',
      displayName: 'MiniMax-M2.7',
      description: 'Overlay default',
      isDefault: true,
      supportedReasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    },
    {
      id: 'MiniMax-M2.5',
      model: 'MiniMax-M2.5',
      displayName: 'MiniMax-M2.5',
      description: 'Overlay secondary',
      isDefault: false,
      supportedReasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    },
  ];

  const merged = mergeModelCatalog(baseModels, overlayModels);
  assert.deepEqual(merged.map((model) => model.model), ['MiniMax-M2.7', 'MiniMax-M2.5', 'gpt-5.4']);
  assert.equal(merged[0]?.isDefault, true);
  assert.equal(merged[2]?.isDefault, false);
});

test('CodexAppClient can expose overlay-only model catalogs for non-native providers', async () => {
  const overlayModels: ModelInfo[] = [
    {
      id: 'MiniMax-M2.7',
      model: 'MiniMax-M2.7',
      displayName: 'MiniMax-M2.7',
      description: 'Overlay default',
      isDefault: true,
      supportedReasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    },
    {
      id: 'MiniMax-M2.5',
      model: 'MiniMax-M2.5',
      displayName: 'MiniMax-M2.5',
      description: 'Overlay secondary',
      isDefault: false,
      supportedReasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    },
  ];
  const client = new CodexAppClient(
    'codex',
    '',
    false,
    new Logger('error', path.join(os.tmpdir(), 'telegram-codex-client-test.log')),
    process.platform,
    overlayModels,
    'overlay-only',
  ) as any;
  client.request = async () => ({
    data: [{
      id: 'gpt-5.4',
      model: 'gpt-5.4',
      displayName: 'gpt-5.4',
      description: 'Base default',
      isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
      defaultReasoningEffort: 'medium',
    }],
    nextCursor: null,
  });

  const models = await client.listModels();
  assert.deepEqual(models.map((model: ModelInfo) => model.model), ['MiniMax-M2.7', 'MiniMax-M2.5']);
});

test('CodexAppClient serializes concurrent start requests for one profile runtime', async () => {
  const client = new CodexAppClient(
    'codex',
    '',
    false,
    new Logger('error', path.join(os.tmpdir(), 'telegram-codex-client-start-lock.test.log')),
    process.platform,
  ) as any;

  let startServerCalls = 0;
  let releaseStart!: () => void;
  client.startServer = async () => {
    startServerCalls += 1;
    await new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    client.connected = true;
  };

  const first = client.start();
  const second = client.start();
  assert.equal(startServerCalls, 1);
  releaseStart();
  await Promise.all([first, second]);
  assert.equal(startServerCalls, 1);
});

test('Codex transport drops late messages and close events from a replaced socket', async (t) => {
  const client = new CodexAppClient('codex', '', false, new Logger('error', path.join(os.tmpdir(), 'codex-transport.log'))) as any;
  const sockets: FakeSocket[] = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    close() {}
    send() {}
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as any;
  t.after(async () => { globalThis.WebSocket = original; await client.stop(); });
  let notifications = 0;
  let disconnects = 0;
  client.on('notification', () => notifications++);
  client.on('disconnected', () => disconnects++);
  await client.connectWebSocket('ws://localhost', client.connectionGeneration);
  assert.equal(client.isConnected(), false);
  await client.stop();
  await client.connectWebSocket('ws://localhost', client.connectionGeneration);
  client.connected = true;
  const late = new MessageEvent('message', { data: JSON.stringify({ method: 'turn/started' }) });
  sockets[0]!.dispatchEvent(late);
  sockets[0]!.dispatchEvent(new Event('close'));
  assert.equal(notifications, 0);
  assert.equal(disconnects, 0);
  assert.equal(client.socket, sockets[1]);
  sockets[1]!.dispatchEvent(late);
  assert.equal(notifications, 1);
  const pending = client.sendRequest('thread/read', {}, 1000);
  sockets[1]!.dispatchEvent(new Event('close'));
  await assert.rejects(pending, /disconnected/);
  assert.equal(client.pending.size, 0);
  assert.equal(disconnects, 1);
});

test('Codex transport releases timed-out requests and does not publish readiness before initialization', async () => {
  const client = new CodexAppClient('codex', '', false, new Logger('error', path.join(os.tmpdir(), 'codex-rpc.log'))) as any;
  const sent: any[] = [];
  client.send = (message: unknown) => sent.push(message);
  client.readAccountIdentity = client.readAccountRateLimits = async () => null;
  let agent: string | null = null;
  client.on('connected', () => { agent = client.getUserAgent(); });
  const handshake = client.initialize(client.connectionGeneration);
  assert.equal(client.isConnected(), false);
  client.handleMessage(JSON.stringify({ id: sent[0].id, result: { userAgent: 'test/1' } }));
  await handshake;
  assert.equal(agent, 'test/1');
  assert.equal(sent[1].method, 'initialized');
  await assert.rejects(client.sendRequest('test/slow', {}, 5), /timed out: test\/slow/);
  assert.equal(client.pending.size, 0);
  client.handleMessage(JSON.stringify({ id: sent[2].id, result: 'late result' }));
  client.send = () => { throw new Error('closed socket'); };
  await assert.rejects(client.sendRequest('test/closed', {}, 1000), /closed socket/);
  assert.equal(client.pending.size, 0);
  await client.stop();
});

test('CodexAppClient sends an explicit default collaboration mode payload', async () => {
  const client = new CodexAppClient(
    'codex',
    '',
    false,
    new Logger('error', path.join(os.tmpdir(), 'telegram-codex-client-default-mode.test.log')),
    process.platform,
  ) as any;

  let requestPayload: any = null;
  client.request = async (_method: string, params: any) => {
    requestPayload = params;
    return { turn: { id: 'turn-1', status: 'running' } };
  };

  await client.startTurn({
    threadId: 'thread-1',
    input: [{ type: 'text', text: 'hello', text_elements: [] }],
    approvalPolicy: 'on-request',
    sandboxMode: 'workspace-write',
    cwd: '/tmp/demo',
    model: 'gpt-5.4',
    serviceTier: null,
    effort: 'medium',
    collaborationMode: 'default',
    developerInstructions: null,
  });

  assert.deepEqual(requestPayload?.collaborationMode, {
    mode: 'default',
    settings: {
      model: 'gpt-5.4',
      reasoning_effort: 'medium',
      developer_instructions: '',
    },
  });
  assert.equal(requestPayload.approvalsReviewer, 'user');
});

test('Codex session and goal settings request manual review and map canonical service tiers', async () => {
  const client = new CodexAppClient('codex', '', false, new Logger('error', path.join(os.tmpdir(), 'codex-options.log'))) as any;
  const calls: Record<string, any> = {};
  client.request = async (method: string, params: any) => {
    calls[method] = params;
    if (method === 'model/list') return {
      data: [{
        model: 'new-model', isDefault: true, serviceTiers: [{ id: 'priority' }],
        supportedReasoningEfforts: [{ reasoningEffort: 'max' }, { reasoningEffort: 'ultra' }, 'persistent', 'max', 'x'.repeat(50)],
      }],
    };
    return {
      thread: { id: 'thread-1' }, model: 'new-model', reasoningEffort: 'ultra',
      serviceTier: method === 'thread/start' ? 'priority' : 'default',
    };
  };
  const options = {
    threadId: 'thread-1', scopeId: 'chat-1', approvalPolicy: 'on-request', sandboxMode: 'read-only',
    model: 'new-model', effort: 'ultra', serviceTier: 'fast', collaborationMode: 'default',
  };
  const [model] = await client.listModels();
  assert.deepEqual(model.supportedReasoningEfforts, ['max', 'ultra', 'persistent']);
  assert.deepEqual(model.supportedServiceTiers, ['fast']);
  assert.equal((await client.startThread(options)).serviceTier, 'fast');
  assert.equal((await client.resumeThread(options)).serviceTier, null);
  await client.configureGoal(options);
  for (const method of ['thread/start', 'thread/resume', 'thread/settings/update']) {
    assert.equal(calls[method].approvalsReviewer, 'user');
    assert.equal(calls[method].scopeId, undefined);
    assert.equal(calls[method].persistExtendedHistory, undefined);
  }
  assert.equal(calls['thread/resume'].excludeTurns, true);
  const settings = calls['thread/settings/update'];
  assert.equal(settings.sandboxPolicy.type, 'readOnly');
  assert.equal(settings.effort, 'ultra');
  assert.equal(settings.collaborationMode.settings.reasoning_effort, 'ultra');
});

test('history previews request the newest summaries in chronological order with a legacy fallback', async () => {
  const client = new CodexAppClient('codex', '', false, new Logger('error', path.join(os.tmpdir(), 'codex-history.log'))) as any;
  const calls: unknown[] = [];
  let failure: Error | null = null;
  client.request = async (method: string, params: any) => {
    calls.push([method, params]);
    if (method === 'thread/read') {
      return { thread: { id: params.threadId, turns: params.includeTurns ? [{ id: 'a' }, { id: 'b' }, { id: 'c' }] : [] } };
    }
    if (failure) throw failure;
    return { data: [{ id: 'c' }, { id: 'b' }], nextCursor: 'older' };
  };
  const preview = () => client.readThreadWithTurns('thread-1', 2);
  assert.deepEqual((await preview()).turns.map((turn: any) => turn.id), ['b', 'c']);
  assert.deepEqual(calls, [
    ['thread/read', { threadId: 'thread-1', includeTurns: false }],
    ['thread/turns/list', { threadId: 'thread-1', sortDirection: 'desc', limit: 2, itemsView: 'summary', deferImages: true }],
  ]);
  failure = new Error('Method not found');
  assert.deepEqual((await preview()).turns.map((turn: any) => turn.id), ['b', 'c']);
  failure = new Error('Permission denied');
  await assert.rejects(preview(), /Permission denied/);
  assert.equal((await client.readThreadWithTurns('thread-1')).turns.length, 3);
});

test('CodexAppClient sends native review/start payloads unchanged', async () => {
  const client = new CodexAppClient(
    'codex',
    '',
    false,
    new Logger('error', path.join(os.tmpdir(), 'telegram-codex-client-review.test.log')),
    process.platform,
  ) as any;

  let requestMethod: string | null = null;
  let requestPayload: any = null;
  client.request = async (method: string, params: any) => {
    requestMethod = method;
    requestPayload = params;
    return {
      turn: { id: 'review-turn-1', status: 'running' },
      reviewThreadId: 'review-thread-1',
    };
  };

  const result = await client.startReview({
    threadId: 'thread-1',
    target: { type: 'baseBranch', branch: 'main' },
    delivery: 'detached',
  });

  assert.equal(requestMethod, 'review/start');
  assert.deepEqual(requestPayload, {
    threadId: 'thread-1',
    target: { type: 'baseBranch', branch: 'main' },
    delivery: 'detached',
  });
  assert.deepEqual(result, {
    turnId: 'review-turn-1',
    reviewThreadId: 'review-thread-1',
  });
});

test('CodexAppClient wraps native thread goal methods', async () => {
  const client = new CodexAppClient(
    'codex',
    '',
    false,
    new Logger('error', path.join(os.tmpdir(), 'telegram-codex-client-goal.test.log')),
    process.platform,
  ) as any;

  const requests: Array<{ method: string; params: unknown }> = [];
  client.request = async (method: string, params: unknown) => {
    requests.push({ method, params });
    if (method === 'thread/goal/clear') {
      return { cleared: true };
    }
    return {
      goal: {
        threadId: 'thread-1',
        objective: 'Ship goal support',
        status: 'active',
        tokenBudget: 1000,
        tokensUsed: 10,
        timeUsedSeconds: 5,
        createdAt: 1700000000,
        updatedAt: '2026-07-09T00:00:05.000Z',
      },
    };
  };

  const goal = await client.setGoal({
    threadId: 'thread-1',
    objective: 'Ship goal support',
    status: 'active',
    tokenBudget: 1000,
  });
  assert.equal(goal.objective, 'Ship goal support');
  assert.equal(goal.status, 'active');
  assert.equal(goal.createdAt, '2023-11-14T22:13:20.000Z');
  assert.equal(goal.updatedAt, '2026-07-09T00:00:05.000Z');

  await client.setGoal({ threadId: 'thread-1', status: 'paused' });
  await client.setGoal({ threadId: 'thread-1', tokenBudget: null });
  await client.getGoal('thread-1');
  assert.equal(await client.clearGoal('thread-1'), true);

  assert.deepEqual(requests, [{
    method: 'thread/goal/set',
    params: {
      threadId: 'thread-1',
      objective: 'Ship goal support',
      status: 'active',
      tokenBudget: 1000,
      origin: 'user',
    },
  }, {
    method: 'thread/goal/set',
    params: { threadId: 'thread-1', status: 'paused', origin: 'user' },
  }, {
    method: 'thread/goal/set',
    params: { threadId: 'thread-1', tokenBudget: null, origin: 'user' },
  }, {
    method: 'thread/goal/get',
    params: { threadId: 'thread-1' },
  }, {
    method: 'thread/goal/clear',
    params: { threadId: 'thread-1', origin: 'user' },
  }]);
});
