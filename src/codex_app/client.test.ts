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
        createdAt: '2026-07-09T00:00:00.000Z',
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

  await client.getGoal('thread-1');
  assert.equal(await client.clearGoal('thread-1'), true);

  assert.deepEqual(requests, [{
    method: 'thread/goal/set',
    params: {
      threadId: 'thread-1',
      objective: 'Ship goal support',
      status: 'active',
      tokenBudget: 1000,
    },
  }, {
    method: 'thread/goal/get',
    params: { threadId: 'thread-1' },
  }, {
    method: 'thread/goal/clear',
    params: { threadId: 'thread-1' },
  }]);
});
