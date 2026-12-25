import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { Logger } from '../logger.js';
import type {
  EngineNotification as JsonRpcNotification,
  EngineServerRequest as JsonRpcServerRequest,
  ListThreadsOptions,
  ReviewTarget,
  ResumeThreadOptions,
  StartReviewOptions,
  StartThreadOptions,
  StartTurnOptions,
  SteerTurnOptions,
} from '../engine/types.js';
import type {
  AccountIdentitySnapshot,
  AccountRateLimitSnapshot,
  AppThread,
  AppThreadTurn,
  AppThreadTurnItem,
  AppThreadWithTurns,
  CreditsSnapshot,
  ModelInfo,
  RateLimitWindow,
  ReasoningEffortValue,
  SandboxModeValue,
  ServiceTierValue,
  ThreadGoal,
  ThreadGoalStatus,
  ThreadSessionState,
  ThreadStatusKind,
} from '../types.js';
import { getDesktopOpenSupport } from '../platform/capabilities.js';
import { spawnCommand } from '../process/spawn_command.js';
import { buildThreadDeepLink, openUrl } from './deeplink.js';
import { sanitizeAssistantText } from '../assistant_text.js';
import { parseReasoningEffort, parseServiceTier } from '../model_options.js';

export type {
  EngineNotification as JsonRpcNotification,
  EngineServerRequest as JsonRpcServerRequest,
  ListThreadsOptions,
  LocalImageTurnInput,
  ResumeThreadOptions,
  ReviewDelivery,
  ReviewTarget,
  StartReviewOptions,
  StartThreadOptions,
  StartTurnOptions,
  SteerTurnOptions,
  TextTurnInput,
  TurnInput,
} from '../engine/types.js';

interface JsonRpcResponse {
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const PLAN_MODE_DEVELOPER_INSTRUCTIONS = [
  'When you need user input in plan mode, ask one concrete decision at a time.',
  'Prefer requestUserInput questions with 2-3 mutually exclusive options.',
  'Put the recommended option first.',
  'Keep option labels concise and descriptions short and user-facing.',
  'Use isOther only when a custom answer would materially help.',
].join('\n');

export class CodexAppClient extends EventEmitter {
  private child: ChildProcessByStdio<null, Readable, Readable> | null = null;
  private socket: WebSocket | null = null;
  private requestId = 0;
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (reason: unknown) => void }>();
  private desiredRunning = false;
  private startPromise: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectionGeneration = 0;
  private reconnectDelayMs = 1500;
  private connected = false;
  private userAgent: string | null = null;
  private accountIdentity: AccountIdentitySnapshot | null = null;
  private accountRateLimits: AccountRateLimitSnapshot | null = null;
  private ignoredRateLimitReadErrorLogged = false;

  constructor(
    private readonly codexCliBin: string,
    private readonly launchCommand: string,
    private readonly autolaunch: boolean,
    private readonly logger: Logger,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly modelCatalogOverlay: ModelInfo[] = [],
    private readonly modelCatalogMode: 'merge' | 'overlay-only' = 'merge',
  ) {
    super();
  }

  isConnected(): boolean {
    return this.connected;
  }

  getUserAgent(): string | null {
    return this.userAgent;
  }

  getAccountIdentity(): AccountIdentitySnapshot | null {
    return this.accountIdentity;
  }

  getAccountRateLimits(): AccountRateLimitSnapshot | null {
    return this.accountRateLimits;
  }

  async readAccountIdentity(): Promise<AccountIdentitySnapshot | null> {
    this.accountIdentity = readCodexAccountIdentity();
    return this.accountIdentity;
  }

  async start(): Promise<void> {
    this.desiredRunning = true;
    if (this.connected) {
      return;
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const startTask = this.startServer().finally(() => {
      if (this.startPromise === startTask) {
        this.startPromise = null;
      }
    });
    this.startPromise = startTask;
    await startTask;
  }

  async stop(): Promise<void> {
    this.desiredRunning = false;
    this.startPromise = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeConnection(new Error('Codex app bridge stopped'));
  }

  async listThreads(options: ListThreadsOptions): Promise<AppThread[]> {
    const result = await this.request('thread/list', {
      limit: options.limit,
      sortKey: 'updated_at',
      searchTerm: options.searchTerm ?? null,
      archived: options.archived ?? false,
    });
    const rows = Array.isArray((result as any).data) ? (result as any).data : [];
    return rows.map(mapThread);
  }

  async readThread(threadId: string, includeTurns = false): Promise<AppThread | null> {
    const result = await this.request('thread/read', { threadId, includeTurns });
    const thread = (result as any).thread;
    return thread ? mapThread(thread) : null;
  }

  async readThreadWithTurns(threadId: string, limit?: number): Promise<AppThreadWithTurns | null> {
    if (limit !== undefined) {
      const thread = await this.readThread(threadId, false);
      if (!thread) return null;
      try {
        const page = await this.request('thread/turns/list', {
          threadId, sortDirection: 'desc', limit, itemsView: 'summary', deferImages: true,
        }) as { data: unknown[] };
        if (!Array.isArray(page?.data)) throw new Error('Invalid thread/turns/list response');
        return { ...thread, turns: page.data.slice(0, limit).reverse().map(mapThreadTurn) };
      } catch (error) {
        // Only legacy servers without pagination should load the full thread.
        if ((error as { code?: number })?.code !== -32601
          && !/method.*not found|unknown method|unknown variant .thread\/turns\/list/i.test(String(error))) throw error;
      }
    }
    const result = await this.request('thread/read', { threadId, includeTurns: true });
    const thread = (result as any).thread;
    if (!thread) return null;
    if (limit !== undefined && Array.isArray(thread.turns)) {
      return mapThreadWithTurns({ ...thread, turns: thread.turns.slice(-limit) });
    }
    return mapThreadWithTurns(thread);
  }

  async renameThread(threadId: string, name: string): Promise<void> {
    await this.request('thread/name/set', { threadId, name });
  }

  async archiveThread(threadId: string): Promise<void> {
    await this.request('thread/archive', { threadId });
  }

  async unarchiveThread(threadId: string): Promise<void> {
    await this.request('thread/unarchive', { threadId });
  }

  async startThread(options: StartThreadOptions): Promise<ThreadSessionState> {
    const result = await this.request('thread/start', {
      cwd: options.cwd,
      approvalPolicy: options.approvalPolicy,
      approvalsReviewer: 'user',
      model: options.model,
      modelProvider: null,
      serviceTier: options.serviceTier,
      sandbox: options.sandboxMode,
      config: null,
      serviceName: null,
      baseInstructions: null,
      developerInstructions: null,
      personality: null,
      ephemeral: null,
      experimentalRawEvents: false,
    });
    return mapThreadSessionState(result);
  }

  async resumeThread(options: ResumeThreadOptions): Promise<ThreadSessionState> {
    const result = await this.request('thread/resume', {
      threadId: options.threadId,
      cwd: null,
      approvalPolicy: null,
      approvalsReviewer: 'user',
      baseInstructions: null,
      developerInstructions: null,
      config: null,
      sandbox: null,
      model: null,
      modelProvider: null,
      personality: null,
      excludeTurns: true,
    });
    return mapThreadSessionState(result);
  }

  async startTurn(options: StartTurnOptions): Promise<{ id: string; status: string }> {
    const result = await this.request('turn/start', {
      threadId: options.threadId,
      input: options.input,
      cwd: options.cwd,
      approvalPolicy: options.approvalPolicy,
      approvalsReviewer: 'user',
      sandboxPolicy: mapSandboxPolicy(options.sandboxMode),
      model: options.model,
      serviceTier: options.serviceTier,
      effort: options.effort,
      summary: null,
      personality: null,
      outputSchema: null,
      collaborationMode: serializeCollaborationMode(options),
    });
    return (result as any).turn;
  }

  async startReview(options: StartReviewOptions): Promise<{ turnId: string; reviewThreadId: string }> {
    const result = await this.request('review/start', {
      threadId: options.threadId,
      target: serializeReviewTarget(options.target),
      delivery: options.delivery ?? undefined,
    });
    const turnId = typeof (result as any)?.turn?.id === 'string'
      ? (result as any).turn.id
      : String((result as any)?.turn?.id ?? '');
    const reviewThreadId = typeof (result as any)?.reviewThreadId === 'string'
      ? (result as any).reviewThreadId
      : options.threadId;
    if (!turnId) {
      throw new Error('review/start returned an empty turn id');
    }
    return { turnId, reviewThreadId };
  }

  async steerTurn(options: SteerTurnOptions): Promise<{ turnId: string }> {
    return this.request('turn/steer', {
      threadId: options.threadId,
      input: options.input,
      expectedTurnId: options.turnId,
    }) as Promise<{ turnId: string }>;
  }

  async listModels(): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    let cursor: string | null = null;
    do {
      const result = await this.request('model/list', { cursor, limit: 100, includeHidden: false });
      const rows = Array.isArray((result as any).data) ? (result as any).data : [];
      models.push(...rows.map(mapModel));
      cursor = typeof (result as any).nextCursor === 'string' ? (result as any).nextCursor : null;
    } while (cursor);
    if (this.modelCatalogMode === 'overlay-only' && this.modelCatalogOverlay.length > 0) {
      return this.modelCatalogOverlay;
    }
    return mergeModelCatalog(models, this.modelCatalogOverlay);
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    await this.request('turn/interrupt', { threadId, turnId });
  }

  async readAccountRateLimits(): Promise<AccountRateLimitSnapshot | null> {
    const result = await this.request('account/rateLimits/read', undefined);
    const mapped = mapAccountRateLimitResponse(result);
    this.accountRateLimits = mapped;
    return mapped;
  }

  async requestRaw(method: string, params: unknown): Promise<unknown> {
    return this.request(method, params);
  }

  async revealThread(threadId: string): Promise<void> {
    const desktopOpen = getDesktopOpenSupport(this.platform);
    if (!desktopOpen.available) {
      throw new Error(desktopOpen.reason || 'desktop open is unavailable on this host');
    }
    const url = buildThreadDeepLink(threadId);
    await openUrl(url, this.platform);
  }

  async getGoal(threadId: string): Promise<ThreadGoal | null> {
    const result = await this.request('thread/goal/get', { threadId });
    return mapThreadGoalOrNull(result);
  }

  async setGoal(options: {
    threadId: string;
    objective?: string | null;
    status?: ThreadGoalStatus | null;
    tokenBudget?: number | null;
  }): Promise<ThreadGoal> {
    const result = await this.request('thread/goal/set', {
      threadId: options.threadId,
      objective: options.objective ?? null,
      status: options.status ?? null,
      tokenBudget: options.tokenBudget ?? null,
    });
    const goal = mapThreadGoalOrNull(result);
    if (!goal) {
      throw new Error('thread/goal/set returned an empty goal');
    }
    return goal;
  }

  async clearGoal(threadId: string): Promise<boolean> {
    const result = await this.request('thread/goal/clear', { threadId });
    if (typeof result === 'boolean') {
      return result;
    }
    if (result && typeof result === 'object') {
      const cleared = (result as any).cleared ?? (result as any).ok;
      return typeof cleared === 'boolean' ? cleared : true;
    }
    return true;
  }

  async respond(requestId: string | number, result: unknown): Promise<void> {
    this.send({ jsonrpc: '2.0', id: requestId, result });
  }

  async respondError(requestId: string | number, message: string): Promise<void> {
    this.send({ jsonrpc: '2.0', id: requestId, error: { code: -32000, message } });
  }

  private async startServer(): Promise<void> {
    const generation = ++this.connectionGeneration;
    if (this.autolaunch && this.launchCommand.trim()) {
      const launcher = spawn(this.launchCommand, { shell: true, detached: true, stdio: 'ignore' });
      launcher.unref();
    } else if (this.autolaunch) {
      this.logger.warn('codex.desktop_autolaunch_skipped', { reason: 'no launch command configured' });
    }
    const port = await reservePort();
    if (generation !== this.connectionGeneration) throw new Error('Codex startup cancelled');
    const url = `ws://127.0.0.1:${port}`;
    const child = spawnCommand(this.codexCliBin, ['app-server', '--listen', url], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stderr?.on('data', chunk => {
      this.logger.debug('codex.app-server.stderr', chunk.toString().trim());
    });
    child.stdout?.on('data', chunk => {
      this.logger.debug('codex.app-server.stdout', chunk.toString().trim());
    });
    child.once('error', (error) => {
      if (this.child !== child) return;
      this.handleDisconnect({ error: error.message, source: 'process-error' });
    });
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.handleDisconnect({ code, signal, source: 'process-exit' });
    });
    try {
      await this.connectWebSocket(url, generation);
      if (generation !== this.connectionGeneration) throw new Error('Codex startup cancelled');
      await this.initialize(generation);
    } catch (error) {
      if (generation === this.connectionGeneration) this.closeConnection(new Error('Codex startup failed'));
      throw error;
    }
  }

  private async connectWebSocket(url: string, generation: number): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 10_000) {
      if (generation !== this.connectionGeneration) throw new Error('Codex process stopped during startup');
      try {
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(url);
          const onError = () => {
            clearTimeout(timer);
            ws.removeEventListener('open', onOpen);
            ws.removeEventListener('error', onError);
            ws.close();
            reject(new Error('WebSocket connect failed'));
          };
          const onOpen = () => {
            clearTimeout(timer);
            ws.removeEventListener('error', onError);
            if (generation !== this.connectionGeneration) {
              onError();
              return;
            }
            this.socket = ws;
            ws.addEventListener('message', message => {
              if (this.socket === ws) this.handleMessage(String(message.data));
            });
            ws.addEventListener('close', () => {
              if (this.socket !== ws) return;
              this.handleDisconnect({ code: 'ws-close', source: 'websocket-close' });
            });
            ws.addEventListener('error', err => {
              if (this.socket !== ws) return;
              this.logger.warn('codex.ws.error', String((err as ErrorEvent).message ?? 'unknown'));
            });
            resolve();
          };
          const timer = setTimeout(onError, 1500);
          ws.addEventListener('open', onOpen, { once: true });
          ws.addEventListener('error', onError, { once: true });
        });
        return;
      } catch {
        await sleep(250);
      }
    }
    throw new Error(`Timed out connecting to ${url}`);
  }

  private async initialize(generation: number): Promise<void> {
    const result = await this.sendRequest('initialize', {
      clientInfo: {
        name: 'telegram-codex-app-bridge',
        title: 'Telegram Codex App Bridge',
        version: '0.1.0',
      },
      capabilities: {
        experimentalApi: true,
        optOutNotificationMethods: [
          'codex/event/agent_reasoning_delta',
          'codex/event/reasoning_content_delta',
          'codex/event/reasoning_raw_content_delta',
          'codex/event/exec_command_output_delta',
          'codex/event/exec_command_begin',
          'codex/event/exec_command_end',
          'item/commandExecution/outputDelta',
          'item/fileChange/outputDelta',
        ]
      }
    }, 10_000);
    if (generation !== this.connectionGeneration) throw new Error('Codex startup cancelled');
    this.userAgent = (result as any).userAgent ?? null;
    this.send({ jsonrpc: '2.0', method: 'initialized' });
    this.connected = true;
    this.reconnectDelayMs = 1500;
    this.emit('connected');
    void this.readAccountIdentity().catch((error) => {
      this.logger.warn('codex.account_identity_read_failed', { error: String(error) });
    });
    void this.readAccountRateLimits().catch((error) => {
      if (shouldIgnoreAccountRateLimitReadError(error)) {
        if (!this.ignoredRateLimitReadErrorLogged) {
          this.ignoredRateLimitReadErrorLogged = true;
          this.logger.info('codex.account_rate_limits_unavailable', {
            reason: 'unsupported_plan_type',
            error: String(error),
          });
        }
        return;
      }
      this.logger.warn('codex.account_rate_limits_read_failed', { error: String(error) });
    });
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    if (!this.socket || !this.connected) {
      await this.start();
    }
    return this.sendRequest(method, params, 60_000);
  }

  private sendRequest(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = String(++this.requestId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('codex app-server socket is not open');
    }
    this.socket.send(JSON.stringify(payload));
  }

  private handleMessage(raw: string): void {
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch (error) {
      this.logger.warn('codex.message.parse_failed', { raw, error: String(error) });
      return;
    }

    if (!message || typeof message !== 'object') return;
    if ('id' in message && !('method' in message)) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      if (message.error) {
        pending.reject(Object.assign(new Error(message.error.message || 'JSON-RPC error'), { code: message.error.code }));
      } else {
        pending.resolve((message as JsonRpcResponse).result);
      }
      return;
    }

    if ('id' in message && 'method' in message) {
      this.emit('serverRequest', message satisfies JsonRpcServerRequest);
      return;
    }

    if ('method' in message) {
      if (message.method === 'account/rateLimits/updated') {
        const params = message.params as any;
        this.accountRateLimits = mapRateLimitSnapshot(params?.rateLimits ?? null);
      }
      this.emit('notification', message satisfies JsonRpcNotification);
    }
  }

  private closeConnection(error: Error): void {
    this.connectionGeneration += 1;
    const { child, socket } = this;
    this.child = null;
    this.socket = null;
    this.connected = false;
    this.userAgent = null;
    this.accountIdentity = null;
    this.accountRateLimits = null;
    this.rejectPending(error);
    socket?.close();
    if (child && child.exitCode === null && !child.killed) child.kill('SIGTERM');
  }

  private handleDisconnect(meta: Record<string, unknown>): void {
    const wasReady = this.connected;
    this.closeConnection(new Error(`codex app-server disconnected: ${JSON.stringify(meta)}`));
    if (!wasReady) return;
    this.emit('disconnected', meta);
    if (this.desiredRunning) {
      this.scheduleReconnect();
    }
  }

  private rejectPending(error: Error): void {
    for (const { reject } of this.pending.values()) {
      reject(error);
    }
    this.pending.clear();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || !this.desiredRunning) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, 30_000);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.start();
      } catch (error) {
        this.logger.error('codex.reconnect_failed', { error: String(error) });
        this.scheduleReconnect();
      }
    }, delay);
  }
}

function readCodexAccountIdentity(
  authPath = path.join(os.homedir(), '.codex', 'auth.json'),
): AccountIdentitySnapshot | null {
  try {
    const raw = JSON.parse(fs.readFileSync(authPath, 'utf8')) as {
      auth_mode?: unknown;
      account_id?: unknown;
      tokens?: {
        id_token?: unknown;
        access_token?: unknown;
      };
    };
    const idPayload = decodeJwtPayload(typeof raw.tokens?.id_token === 'string' ? raw.tokens.id_token : null);
    const accessPayload = decodeJwtPayload(typeof raw.tokens?.access_token === 'string' ? raw.tokens.access_token : null);
    const profile = accessPayload?.['https://api.openai.com/profile'];
    const auth = idPayload?.['https://api.openai.com/auth'];
    return {
      email: firstString(
        profile && typeof profile === 'object' ? (profile as Record<string, unknown>).email : null,
        idPayload?.email,
      ),
      name: firstString(idPayload?.name),
      authMode: firstString(raw.auth_mode, idPayload?.auth_provider),
      accountId: firstString(
        raw.account_id,
        auth && typeof auth === 'object' ? (auth as Record<string, unknown>).chatgpt_account_id : null,
      ),
    };
  } catch {
    return null;
  }
}

function decodeJwtPayload(token: string | null): Record<string, unknown> | null {
  if (!token) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) {
    return null;
  }
  try {
    const normalized = parts[1]
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
    return JSON.parse(Buffer.from(normalized, 'base64').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function optionalString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value;
  }
  return null;
}

function optionalFiniteNumber(value: unknown): number | null {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to reserve TCP port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function mapThread(raw: any): AppThread {
  return {
    threadId: String(raw.id),
    name: raw.name ? String(raw.name) : null,
    preview: sanitizeAssistantText(String(raw.preview || '(empty)')) ?? '(empty)',
    cwd: raw.cwd ? String(raw.cwd) : null,
    modelProvider: raw.modelProvider ? String(raw.modelProvider) : null,
    status: mapThreadStatus(raw.status),
    updatedAt: Number(raw.updatedAt || 0),
  };
}

function mapThreadWithTurns(raw: any): AppThreadWithTurns {
  return {
    ...mapThread(raw),
    turns: Array.isArray(raw.turns) ? raw.turns.map(mapThreadTurn) : [],
  };
}

function mapThreadTurn(raw: any): AppThreadTurn {
  return {
    id: String(raw?.id ?? ''),
    status: extractStructuredString(raw?.status),
    error: extractStructuredString(raw?.error),
    items: Array.isArray(raw?.items) ? raw.items.map(mapThreadTurnItem) : [],
  };
}

function mapThreadTurnItem(raw: any): AppThreadTurnItem {
  return {
    id: raw?.id ? String(raw.id) : null,
    type: typeof raw?.type === 'string' ? raw.type : 'unknown',
    phase: typeof raw?.phase === 'string' && raw.phase.trim() ? raw.phase : null,
    text: extractStructuredText(raw),
  };
}

function mapThreadStatus(raw: any): ThreadStatusKind {
  const type = raw?.type;
  if (type === 'active' || type === 'idle' || type === 'notLoaded' || type === 'systemError') {
    return type;
  }
  return 'idle';
}

function mapThreadSessionState(raw: any): ThreadSessionState {
  return {
    thread: mapThread(raw.thread),
    model: String(raw.model),
    modelProvider: String(raw.modelProvider),
    serviceTier: parseServiceTier(raw.serviceTier),
    reasoningEffort: parseReasoningEffort(raw.reasoningEffort),
    cwd: String(raw.cwd),
  };
}

function mapThreadGoalOrNull(raw: any): ThreadGoal | null {
  const goal = raw?.goal ?? raw?.threadGoal ?? raw?.data ?? raw;
  if (!goal || typeof goal !== 'object') {
    return null;
  }
  const threadId = firstString(goal.threadId, goal.thread_id);
  if (!threadId) {
    return null;
  }
  const status = mapThreadGoalStatus(goal.status);
  if (!status) {
    throw new Error(`Unsupported thread goal status: ${String(goal.status)}`);
  }
  return {
    threadId,
    objective: typeof goal.objective === 'string' ? goal.objective : '',
    status,
    tokenBudget: optionalFiniteNumber(goal.tokenBudget ?? goal.token_budget),
    tokensUsed: optionalFiniteNumber(goal.tokensUsed ?? goal.tokens_used),
    timeUsedSeconds: optionalFiniteNumber(goal.timeUsedSeconds ?? goal.time_used_seconds),
    createdAt: optionalString(goal.createdAt ?? goal.created_at),
    updatedAt: optionalString(goal.updatedAt ?? goal.updated_at),
  };
}

function mapThreadGoalStatus(value: unknown): ThreadGoalStatus | null {
  if (
    value === 'active'
    || value === 'paused'
    || value === 'blocked'
    || value === 'usageLimited'
    || value === 'budgetLimited'
    || value === 'complete'
  ) {
    return value;
  }
  return null;
}

function mapModel(raw: any): ModelInfo {
  const efforts: ReasoningEffortValue[] = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts
        .map((entry: any) => parseReasoningEffort(entry?.reasoningEffort ?? entry))
        .filter((value: ReasoningEffortValue | null) => value !== null)
    : [];
  const tiers: ServiceTierValue[] | null = Array.isArray(raw.serviceTiers)
    ? raw.serviceTiers.map((entry: any) => parseServiceTier(entry?.id ?? entry))
      .filter((value: ServiceTierValue | null) => value !== null)
    : null;
  return {
    id: String(raw.id),
    model: String(raw.model),
    displayName: String(raw.displayName || raw.model),
    description: String(raw.description || ''),
    isDefault: Boolean(raw.isDefault),
    supportedReasoningEfforts: [...new Set(efforts)],
    defaultReasoningEffort: parseReasoningEffort(raw.defaultReasoningEffort) ?? efforts[0] ?? 'none',
    ...(tiers && { supportedServiceTiers: [...new Set(tiers)] }),
  };
}

export function mergeModelCatalog(baseModels: ModelInfo[], overlayModels: ModelInfo[]): ModelInfo[] {
  if (overlayModels.length === 0) {
    return baseModels;
  }
  const overlayKeys = new Set(overlayModels.map((model) => model.model));
  const hasOverlayDefault = overlayModels.some((model) => model.isDefault);
  const merged: ModelInfo[] = overlayModels.map((overlay) => {
    const base = baseModels.find((model) => model.model === overlay.model) ?? null;
    return {
      ...(base ?? {}),
      ...overlay,
      isDefault: overlay.isDefault || (!hasOverlayDefault && Boolean(base?.isDefault)),
    };
  });
  for (const base of baseModels) {
    if (overlayKeys.has(base.model)) {
      continue;
    }
    merged.push({
      ...base,
      isDefault: hasOverlayDefault ? false : base.isDefault,
    });
  }
  return merged;
}

function mapSandboxPolicy(mode: SandboxModeValue): { type: 'readOnly' | 'workspaceWrite' | 'dangerFullAccess' } {
  if (mode === 'read-only') {
    return { type: 'readOnly' };
  }
  if (mode === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  return { type: 'workspaceWrite' };
}

function serializeCollaborationMode(options: StartTurnOptions): Record<string, unknown> | null {
  if (options.collaborationMode === 'plan') {
    return {
      mode: 'plan',
      settings: {
        model: options.model,
        reasoning_effort: options.effort,
        developer_instructions: options.developerInstructions ?? PLAN_MODE_DEVELOPER_INSTRUCTIONS,
      },
    };
  }
  if (options.collaborationMode === 'default') {
    return {
      mode: 'default',
      settings: {
        model: options.model,
        reasoning_effort: options.effort,
        developer_instructions: options.developerInstructions ?? '',
      },
    };
  }
  return null;
}

function serializeReviewTarget(target: ReviewTarget): Record<string, unknown> {
  switch (target.type) {
    case 'uncommittedChanges':
      return { type: 'uncommittedChanges' };
    case 'baseBranch':
      return { type: 'baseBranch', branch: target.branch };
    case 'commit':
      return {
        type: 'commit',
        sha: target.sha,
        title: target.title ?? null,
      };
    case 'custom':
      return {
        type: 'custom',
        instructions: target.instructions,
      };
    default: {
      const exhaustiveCheck: never = target;
      throw new Error(`Unsupported review target: ${String(exhaustiveCheck)}`);
    }
  }
}

function mapAccountRateLimitResponse(raw: any): AccountRateLimitSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const byLimitId = raw.rateLimitsByLimitId && typeof raw.rateLimitsByLimitId === 'object'
    ? raw.rateLimitsByLimitId as Record<string, unknown>
    : null;
  const codexRateLimit = byLimitId?.codex ?? raw.rateLimits ?? null;
  return mapRateLimitSnapshot(codexRateLimit);
}

function extractStructuredText(value: any): string | null {
  const directText = extractTextCandidate(value?.text)
    ?? extractTextCandidate(value?.content)
    ?? extractTextCandidate(value?.message)
    ?? extractTextCandidate(value?.value);
  if (directText !== null) {
    return sanitizeAssistantText(directText);
  }
  return sanitizeAssistantText(extractTextCandidate(value));
}

function extractStructuredString(value: any): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }
  const candidate = extractTextCandidate(value)
    ?? extractTextCandidate(value?.message)
    ?? extractTextCandidate(value?.error);
  if (candidate !== null) {
    return candidate;
  }
  const type = value?.type;
  if (typeof type === 'string' && type.trim()) {
    return type;
  }
  return null;
}

function extractTextCandidate(value: any): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }
  for (const key of ['text', 'delta', 'content', 'value', 'message']) {
    const candidate = value[key];
    if (typeof candidate === 'string') {
      return candidate;
    }
  }
  for (const key of ['parts', 'segments', 'content']) {
    const candidate = value[key];
    if (!Array.isArray(candidate)) {
      continue;
    }
    const text = candidate
      .map((entry) => extractTextCandidate(entry))
      .filter((entry): entry is string => entry !== null)
      .join('');
    if (text) {
      return text;
    }
  }
  return null;
}

function mapRateLimitSnapshot(raw: any): AccountRateLimitSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return {
    limitId: raw.limitId === null || raw.limitId === undefined ? null : String(raw.limitId),
    limitName: raw.limitName === null || raw.limitName === undefined ? null : String(raw.limitName),
    primary: mapRateLimitWindow(raw.primary),
    secondary: mapRateLimitWindow(raw.secondary),
    credits: mapCreditsSnapshot(raw.credits),
    planType: raw.planType === null || raw.planType === undefined ? null : String(raw.planType),
  };
}

function mapRateLimitWindow(raw: any): RateLimitWindow | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return {
    usedPercent: Number.isFinite(Number(raw.usedPercent)) ? Number(raw.usedPercent) : 0,
    windowDurationMins: raw.windowDurationMins === null || raw.windowDurationMins === undefined
      ? null
      : Number(raw.windowDurationMins),
    resetsAt: raw.resetsAt === null || raw.resetsAt === undefined ? null : Number(raw.resetsAt),
  };
}

function mapCreditsSnapshot(raw: any): CreditsSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return {
    hasCredits: Boolean(raw.hasCredits),
    unlimited: Boolean(raw.unlimited),
    balance: raw.balance === null || raw.balance === undefined ? null : String(raw.balance),
  };
}

function shouldIgnoreAccountRateLimitReadError(error: unknown): boolean {
  return error instanceof Error
    && /unknown variant `prolite`/i.test(error.message);
}
