import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { CodexAppClient } from '../codex_app/client.js';
import { Logger } from '../logger.js';
import { CodexEngineProvider } from './codex_provider.js';

test('Codex responses preserve server id type and never cross connections or profiles', async () => {
  const provider = new CodexEngineProvider(
    ['native', 'other'].map(id => ({
      id, displayName: id, cliBin: 'codex', modelCatalogPath: null, modelCatalog: [], defaultModel: null,
    })),
    'native', (scope) => scope === 'other' ? 'other' : 'native', '', false,
    new Logger('error', path.join(os.tmpdir(), 'codex-profile.test.log')),
  );
  const calls: unknown[] = [];
  const ids: string[] = [];
  const retired: string[] = [];
  const detached: string[] = [];
  provider.on('serverRequest', message => ids.push(String(message.id)));
  provider.on('notification', message => {
    if (message.method === 'serverRequest/resolved') retired.push(message.params.requestId);
    if (message.method === 'bridge/profile_disconnected') detached.push(message.params.profileId);
  });
  const client = (profile: string): CodexAppClient => (provider as any).getClient(profile);
  for (const profile of ['native', 'other']) {
    client(profile).respond = async (id, payload) => { calls.push([profile, id, payload]); };
  }
  const ask = (profile: string, id: string | number) => {
    client(profile).emit('serverRequest', {
      id, method: 'item/fileChange/requestApproval', params: { threadId: 'thread', turnId: 'turn' },
    });
    return ids.at(-1)!;
  };
  const first = ask('native', 1);
  const second = ask('other', 1);
  const third = ask('native', '1');
  assert.equal(new Set(ids).size, 3);
  const result = { decision: 'decline' };
  await assert.rejects(provider.respond(first, result, 'other'), /no longer active/);
  assert.ok(provider.isServerRequestPending(first, 'native'));
  await provider.respond(first, result, 'native');
  await assert.rejects(provider.respond(first, result, 'native'), /no longer active/);
  await provider.respond(third, result, 'native');
  assert.deepEqual(calls, [['native', 1, result], ['native', '1', result]]);
  client('other').emit('notification', {
    method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 1 },
  });
  assert.deepEqual(retired, [second]);
  const stale = ask('other', 1);
  client('other').emit('disconnected');
  const next = ask('other', 1);
  assert.notEqual(next, stale);
  await assert.rejects(provider.respond(stale, result), /no longer active/);
  assert.ok(provider.isServerRequestPending(next));
  client('other').emit('notification', {
    method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn' } },
  });
  assert.deepEqual(retired, [second, stale, next]);
  assert.equal(calls.length, 2);
  client('native').emit('connected');
  const beforeReconnect = ask('native', 1);
  await provider.stop();
  assert.deepEqual(detached, ['other', 'native']);
  assert.deepEqual(retired, [second, stale, next, beforeReconnect]);
  assert.equal(provider.isServerRequestPending(beforeReconnect), false);
});
