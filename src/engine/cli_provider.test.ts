import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Logger } from '../logger.js';
import { createClaudeEngineProvider } from './claude_provider.js';
import { createGeminiEngineProvider } from './gemini_provider.js';
import type { EngineNotification, EngineProvider } from './types.js';

function makeProvider(engine: 'claude' | 'gemini', cwd: string): EngineProvider {
  const logger = new Logger('error', path.join(cwd, 'bridge.log'));
  const missing = path.join(cwd, 'missing-cli.exe');
  return engine === 'claude'
    ? createClaudeEngineProvider({ defaultCwd: cwd, claudeCliBin: missing }, logger)
    : createGeminiEngineProvider({
        defaultCwd: cwd, geminiCliBin: missing, geminiDefaultModel: null, geminiModelAllowlist: [],
        geminiIncludeDirectories: [], geminiHeadlessTimeoutMs: 5000,
      }, logger);
}

for (const engine of ['claude', 'gemini'] as const) {
  test(engine + ' CLI spawn failures finish the turn instead of blocking the queue', { timeout: 10000 }, async t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cli-'));
    const app = makeProvider(engine, cwd);
    t.after(async () => {
      await app.stop();
      fs.rmSync(cwd, { recursive: true, force: true });
    });
    const completed: EngineNotification[] = [];
    const done = Promise.withResolvers<void>();
    app.on('notification', event => {
      if (event.method === 'turn/completed') {
        completed.push(event);
        done.resolve();
      }
    });
    const turn = await app.startTurn({
      threadId: engine + '-local-123', input: [{ type: 'text', text: 'hello', text_elements: [] }],
      cwd, model: null, serviceTier: null, effort: null, collaborationMode: null, developerInstructions: null,
      approvalPolicy: 'on-request', sandboxMode: 'workspace-write',
    });
    await done.promise;
    assert.equal(completed.length, 1);
    assert.equal(completed[0]?.params.turnId, turn.id);
    assert.equal(completed[0]?.params.status, 'error');
    assert.match(completed[0]?.params.error, /ENOENT|not found|cannot find/i);
  });
}
