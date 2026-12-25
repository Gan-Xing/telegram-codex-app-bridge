import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  configuredCliBin,
  getDefaultLockPath,
  getDefaultLogPath,
  getDefaultStatusPath,
  getDefaultStorePath,
  loadConfig,
  resolveBridgeRuntimePaths,
} from './config.js';

function withPatchedEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test('resolveBridgeRuntimePaths preserves the legacy default layout for codex', () => {
  const homeDir = path.join(os.tmpdir(), 'telegram-codex-config-home');
  const paths = resolveBridgeRuntimePaths({}, homeDir);
  const expectedHome = path.join(homeDir, '.telegram-codex-app-bridge');

  assert.equal(paths.bridgeEngine, 'codex');
  assert.equal(paths.bridgeInstanceId, null);
  assert.equal(paths.bridgeHome, expectedHome);
  assert.equal(paths.storePath, getDefaultStorePath(expectedHome));
  assert.equal(paths.statusPath, getDefaultStatusPath(expectedHome));
  assert.equal(paths.logPath, getDefaultLogPath(expectedHome));
  assert.equal(paths.lockPath, getDefaultLockPath(expectedHome));
});

test('resolveBridgeRuntimePaths derives a dedicated instance home for gemini by default', () => {
  const homeDir = path.join(os.tmpdir(), 'telegram-codex-gemini-config-home');
  const paths = resolveBridgeRuntimePaths({ BRIDGE_ENGINE: 'gemini' }, homeDir);
  const expectedHome = path.join(homeDir, '.telegram-codex-app-bridge', 'instances', 'gemini');

  assert.equal(paths.bridgeEngine, 'gemini');
  assert.equal(paths.bridgeInstanceId, 'gemini');
  assert.equal(paths.bridgeHome, expectedHome);
  assert.equal(paths.storePath, path.join(expectedHome, 'data', 'bridge.sqlite'));
});

test('resolveBridgeRuntimePaths derives a dedicated instance home for claude by default', () => {
  const homeDir = path.join(os.tmpdir(), 'telegram-codex-claude-config-home');
  const paths = resolveBridgeRuntimePaths({ BRIDGE_ENGINE: 'claude' }, homeDir);
  const expectedHome = path.join(homeDir, '.telegram-codex-app-bridge', 'instances', 'claude');

  assert.equal(paths.bridgeEngine, 'claude');
  assert.equal(paths.bridgeInstanceId, 'claude');
  assert.equal(paths.bridgeHome, expectedHome);
  assert.equal(paths.storePath, path.join(expectedHome, 'data', 'bridge.sqlite'));
});

test('resolveBridgeRuntimePaths derives a dedicated instance home for opencode by default', () => {
  const homeDir = path.join(os.tmpdir(), 'telegram-codex-opencode-config-home');
  const paths = resolveBridgeRuntimePaths({ BRIDGE_ENGINE: 'opencode' }, homeDir);
  const expectedHome = path.join(homeDir, '.telegram-codex-app-bridge', 'instances', 'opencode');

  assert.equal(paths.bridgeEngine, 'opencode');
  assert.equal(paths.bridgeInstanceId, 'opencode');
  assert.equal(paths.bridgeHome, expectedHome);
  assert.equal(paths.storePath, path.join(expectedHome, 'data', 'bridge.sqlite'));
});

test('Codex uses a standalone binary but keeps native and proxy commands separate', () => {
  withPatchedEnv({
    CODEX_REAL_BIN: undefined,
    CODEX_CLI_BIN: 'standalone-codex',
    CODEX_DEFAULT_PROVIDER_PROFILE_ID: undefined,
    CODEX_MODEL_CATALOG_PATH: undefined,
    CODEX_PROVIDER_BASE_URL: undefined,
    CODEX_PROVIDER_ID: undefined,
    CODEX_PROVIDER_NAME: undefined,
    CODEX_PROVIDER_DEFAULT_MODEL: undefined,
    CODEX_PROVIDER_ENV_KEY: undefined,
  }, () => {
    assert.equal(configuredCliBin('codex'), 'standalone-codex');
    process.env.CODEX_PROVIDER_ENV_KEY = 'PROXY_KEY';
    assert.notEqual(configuredCliBin('codex'), process.env.CODEX_CLI_BIN);
    delete process.env.CODEX_PROVIDER_ENV_KEY;
    process.env.CODEX_CLI_BIN = '/scripts/codex-via-cliproxy.sh';
    assert.notEqual(configuredCliBin('codex'), process.env.CODEX_CLI_BIN);
    process.env.CODEX_REAL_BIN = 'native-codex';
    assert.equal(configuredCliBin('codex'), 'native-codex');
    process.env.CODEX_DEFAULT_PROVIDER_PROFILE_ID = 'cliproxyminimax';
    assert.equal(configuredCliBin('codex'), process.env.CODEX_CLI_BIN);
  });
});

test('Codex desktop flags only apply to Codex instances', t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-desktop-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  withPatchedEnv({
    ENV_FILE: path.join(tempDir, '.env'), BRIDGE_HOME: tempDir, BRIDGE_ENGINE: 'codex',
    TG_BOT_TOKEN: 'test-token', TG_ALLOWED_USER_ID: '1', CODEX_APP_AUTOLAUNCH: 'true',
    CODEX_APP_SYNC_ON_OPEN: 'true', CODEX_APP_SYNC_ON_TURN_COMPLETE: 'true',
    CODEX_DEFAULT_PROVIDER_PROFILE_ID: 'openai-native', CODEX_REAL_BIN: 'test-native',
    CODEX_CLI_BIN: 'test-wrapper', STORE_PATH: undefined, STATUS_PATH: undefined,
    LOG_PATH: undefined, LOCK_PATH: undefined,
  }, () => {
    for (const engine of ['codex', 'claude', 'gemini', 'opencode']) {
      process.env.BRIDGE_ENGINE = engine;
      const config = loadConfig();
      assert.equal(config.codexAppAutolaunch, engine === 'codex');
      assert.equal(config.codexAppSyncOnOpen, engine === 'codex');
      assert.equal(config.codexAppSyncOnTurnComplete, engine === 'codex');
      assert.equal(config.codexCliBin, configuredCliBin('codex'));
      assert.equal(config.codexProviderProfiles[0]?.cliBin, 'test-native');
      assert.equal(config.codexProviderProfiles[1]?.cliBin, 'test-wrapper');
    }
  });
});

test('loadConfig reads bridge runtime settings from ENV_FILE', t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-codex-config-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const envFile = path.join(tempDir, '.env.gemini');
  const workspace = path.join(tempDir, 'workspace');
  const bridgeHome = path.join(tempDir, 'bridge-home');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(envFile, [
    'TG_BOT_TOKEN=test-token',
    'TG_ALLOWED_USER_ID=1',
    'BRIDGE_ENGINE=gemini',
    'BRIDGE_INSTANCE_ID=linux144-gemini',
    `BRIDGE_HOME=${bridgeHome}`,
    `DEFAULT_CWD=${workspace}`,
    'LOG_LEVEL=debug',
  ].join('\n'), 'utf8');

  withPatchedEnv({
    ENV_FILE: envFile,
    TG_BOT_TOKEN: undefined,
    TG_ALLOWED_USER_ID: undefined,
    BRIDGE_ENGINE: undefined,
    BRIDGE_INSTANCE_ID: undefined,
    BRIDGE_HOME: undefined,
    DEFAULT_CWD: undefined,
    LOG_LEVEL: undefined,
    STORE_PATH: undefined,
    STATUS_PATH: undefined,
    LOG_PATH: undefined,
    LOCK_PATH: undefined,
  }, () => {
    const config = loadConfig();
    assert.equal(config.envFile, envFile);
    assert.equal(config.bridgeEngine, 'gemini');
    assert.equal(config.bridgeInstanceId, 'linux144-gemini');
    assert.equal(config.bridgeHome, bridgeHome);
    assert.equal(config.defaultCwd, workspace);
    assert.equal(config.logLevel, 'debug');
    assert.equal(config.storePath, path.join(bridgeHome, 'data', 'bridge.sqlite'));
    assert.equal(config.statusPath, path.join(bridgeHome, 'runtime', 'status.json'));
    assert.equal(config.logPath, path.join(bridgeHome, 'logs', 'service.log'));
    assert.equal(config.lockPath, path.join(bridgeHome, 'runtime', 'bridge.lock'));
  });
});

test('loadConfig reads Codex model catalog from a JSON file', t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-codex-model-catalog-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const envFile = path.join(tempDir, '.env.codex');
  const catalogPath = path.join(tempDir, 'catalog.json');
  fs.writeFileSync(catalogPath, JSON.stringify([
    {
      model: 'MiniMax-M2.7',
      displayName: 'MiniMax-M2.7',
      isDefault: true,
      supportedReasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    },
  ]), 'utf8');
  fs.writeFileSync(envFile, [
    'TG_BOT_TOKEN=test-token',
    'TG_ALLOWED_USER_ID=1',
    'BRIDGE_ENGINE=codex',
    `CODEX_MODEL_CATALOG_PATH=${catalogPath}`,
    'CODEX_DEFAULT_PROVIDER_PROFILE_ID=cliproxyminimax',
  ].join('\n'), 'utf8');

  withPatchedEnv({
    ENV_FILE: envFile,
    BRIDGE_HOME: tempDir,
    STORE_PATH: undefined, STATUS_PATH: undefined, LOG_PATH: undefined, LOCK_PATH: undefined,
    TG_BOT_TOKEN: undefined,
    TG_ALLOWED_USER_ID: undefined,
    BRIDGE_ENGINE: undefined,
    CODEX_MODEL_CATALOG_PATH: undefined,
    CODEX_DEFAULT_PROVIDER_PROFILE_ID: undefined,
  }, () => {
    const config = loadConfig();
    assert.equal(config.codexModelCatalogPath, catalogPath);
    assert.ok(config.codexModelCatalog);
    assert.deepEqual(config.codexModelCatalog.map((model) => model.model), ['MiniMax-M2.7']);
    assert.equal(config.codexModelCatalog[0]?.isDefault, true);
  });
});

test('loadConfig keeps OpenAI as the default Codex provider profile when a proxy provider is configured', t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-codex-default-provider-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const envFile = path.join(tempDir, '.env.codex');
  const catalogPath = path.join(tempDir, 'catalog.json');
  fs.writeFileSync(catalogPath, JSON.stringify([
    {
      model: 'MiniMax-M2.7',
      displayName: 'MiniMax-M2.7',
      isDefault: true,
    },
  ]), 'utf8');
  fs.writeFileSync(envFile, [
    'TG_BOT_TOKEN=test-token',
    'TG_ALLOWED_USER_ID=1',
    'BRIDGE_ENGINE=codex',
    `CODEX_MODEL_CATALOG_PATH=${catalogPath}`,
    'CODEX_PROVIDER_ID=cliproxyminimax',
    'CODEX_PROVIDER_DEFAULT_MODEL=MiniMax-M2.7',
  ].join('\n'), 'utf8');

  withPatchedEnv({
    ENV_FILE: envFile,
    BRIDGE_HOME: tempDir,
    STORE_PATH: undefined, STATUS_PATH: undefined, LOG_PATH: undefined, LOCK_PATH: undefined,
    TG_BOT_TOKEN: undefined,
    TG_ALLOWED_USER_ID: undefined,
    BRIDGE_ENGINE: undefined,
    CODEX_MODEL_CATALOG_PATH: undefined,
    CODEX_PROVIDER_ID: undefined,
    CODEX_PROVIDER_DEFAULT_MODEL: undefined,
    CODEX_DEFAULT_PROVIDER_PROFILE_ID: undefined,
  }, () => {
    const config = loadConfig();
    assert.equal(config.codexDefaultProviderProfileId, 'openai-native');
    assert.equal(config.codexProviderProfiles[0]?.id, 'openai-native');
    assert.equal(config.codexProviderProfiles[1]?.id, 'cliproxyminimax');
  });
});

test('loadConfig allows overriding the default Codex provider profile explicitly', t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-codex-explicit-provider-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const envFile = path.join(tempDir, '.env.codex');
  const catalogPath = path.join(tempDir, 'catalog.json');
  fs.writeFileSync(catalogPath, JSON.stringify([
    {
      model: 'MiniMax-M2.7',
      displayName: 'MiniMax-M2.7',
      isDefault: true,
    },
  ]), 'utf8');
  fs.writeFileSync(envFile, [
    'TG_BOT_TOKEN=test-token',
    'TG_ALLOWED_USER_ID=1',
    'BRIDGE_ENGINE=codex',
    `CODEX_MODEL_CATALOG_PATH=${catalogPath}`,
    'CODEX_PROVIDER_ID=cliproxyminimax',
    'CODEX_PROVIDER_DEFAULT_MODEL=MiniMax-M2.7',
    'CODEX_DEFAULT_PROVIDER_PROFILE_ID=cliproxyminimax',
  ].join('\n'), 'utf8');

  withPatchedEnv({
    ENV_FILE: envFile,
    BRIDGE_HOME: tempDir,
    STORE_PATH: undefined, STATUS_PATH: undefined, LOG_PATH: undefined, LOCK_PATH: undefined,
    TG_BOT_TOKEN: undefined,
    TG_ALLOWED_USER_ID: undefined,
    BRIDGE_ENGINE: undefined,
    CODEX_MODEL_CATALOG_PATH: undefined,
    CODEX_PROVIDER_ID: undefined,
    CODEX_PROVIDER_DEFAULT_MODEL: undefined,
    CODEX_DEFAULT_PROVIDER_PROFILE_ID: undefined,
  }, () => {
    const config = loadConfig();
    assert.equal(config.codexDefaultProviderProfileId, 'cliproxyminimax');
    assert.equal(config.codexProviderProfiles[0]?.id, 'cliproxyminimax');
    assert.equal(config.codexProviderProfiles[1]?.id, 'openai-native');
  });
});
