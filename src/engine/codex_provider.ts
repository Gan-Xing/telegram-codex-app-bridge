import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AppConfig, CodexProviderProfileConfig } from '../config.js';
import { CodexAppClient } from '../codex_app/client.js';
import type { Logger } from '../logger.js';
import type {
  AccountIdentitySnapshot,
  AccountRateLimitSnapshot,
  AppThread,
  AppThreadWithTurns,
  ModelInfo,
  ThreadGoal,
  ThreadGoalStatus,
  ThreadSessionState,
} from '../types.js';
import type {
  EngineNotification,
  EngineProvider,
  EngineServerRequest,
  GoalSettings,
  ListThreadsOptions,
  ResumeThreadOptions,
  StartReviewOptions,
  StartThreadOptions,
  StartTurnOptions,
  SteerTurnOptions,
  ReviewStartResult,
  TurnStartResult,
  TurnSteerResult,
} from './types.js';

interface ProfileRuntime {
  profile: CodexProviderProfileConfig;
  client: CodexAppClient;
}

interface PendingRequest {
  profileId: string;
  threadId: string;
  turnId: string;
  id: string | number;
}

export class CodexEngineProvider extends EventEmitter implements EngineProvider {
  readonly engine = 'codex' as const;
  readonly capabilities = {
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
  } as const;

  private readonly profiles = new Map<string, ProfileRuntime>();
  private readonly connectedProfiles = new Set<string>();
  // Server ids are connection-local, may be numeric, and can be reused.
  // Never replay an old SQLite card against a different profile or socket.
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private userAgent: string | null = null;

  constructor(
    profiles: CodexProviderProfileConfig[],
    private defaultProfileId: string,
    private readonly resolveProfileIdForScope: (scopeId?: string | null) => string,
    private readonly launchCommand: string,
    private readonly autolaunch: boolean,
    private readonly logger: Logger,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    super();
    for (const profile of profiles) {
      this.profiles.set(profile.id, {
        profile,
        client: this.createClient(profile),
      });
    }
    if (!this.profiles.has(this.defaultProfileId) && profiles[0]) {
      this.defaultProfileId = profiles[0].id;
    }
  }

  on(event: 'notification', listener: (message: EngineNotification) => void): this;
  on(event: 'serverRequest', listener: (message: EngineServerRequest) => void): this;
  on(event: 'connected', listener: () => void): this;
  on(event: 'disconnected', listener: () => void): this;
  on(event: string, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  async start(): Promise<void> {
    await this.ensureStarted(this.defaultProfileId, this.getClient(this.defaultProfileId));
  }

  async stop(): Promise<void> {
    // A manual /reconnect or account switch also ends connection-local
    // goal ownership, thread attachments and outstanding prompts.
    for (const profileId of this.connectedProfiles) this.retireProfile(profileId);
    this.pendingRequests.clear();
    this.connectedProfiles.clear();
    this.userAgent = null;
    await Promise.all([...this.profiles.values()].map(async ({ client }) => client.stop()));
  }

  isConnected(): boolean {
    return this.connectedProfiles.size > 0;
  }

  getUserAgent(): string | null {
    const defaultClient = this.profiles.get(this.defaultProfileId)?.client ?? null;
    if (defaultClient?.getUserAgent()) {
      return defaultClient.getUserAgent();
    }
    for (const { client } of this.profiles.values()) {
      const userAgent = client.getUserAgent();
      if (userAgent) {
        return userAgent;
      }
    }
    return this.userAgent;
  }

  getAccountIdentity(): AccountIdentitySnapshot | null {
    return this.getClient(this.defaultProfileId).getAccountIdentity();
  }

  readAccountIdentity(): Promise<AccountIdentitySnapshot | null> {
    return this.getClient(this.defaultProfileId).readAccountIdentity();
  }

  getAccountRateLimits(): AccountRateLimitSnapshot | null {
    return this.getClient(this.defaultProfileId).getAccountRateLimits();
  }

  readAccountRateLimits(): Promise<AccountRateLimitSnapshot | null> {
    return this.getClient(this.defaultProfileId).readAccountRateLimits();
  }

  async listThreads(options: ListThreadsOptions): Promise<AppThread[]> {
    const client = await this.ensureProfileClient(this.resolveProfileId(options.scopeId));
    return client.listThreads({
      limit: options.limit,
      searchTerm: options.searchTerm ?? null,
      archived: options.archived ?? false,
    });
  }

  async readThread(threadId: string, includeTurns = false, scopeId?: string | null): Promise<AppThread | null> {
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    return client.readThread(threadId, includeTurns);
  }

  async readThreadWithTurns(threadId: string, scopeId?: string | null, limit?: number): Promise<AppThreadWithTurns | null> {
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    return client.readThreadWithTurns(threadId, limit);
  }

  async renameThread(threadId: string, name: string, scopeId?: string | null): Promise<void> {
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    await client.renameThread(threadId, name);
  }

  async archiveThread(threadId: string, scopeId?: string | null): Promise<void> {
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    await client.archiveThread(threadId);
  }

  async unarchiveThread(threadId: string, scopeId?: string | null): Promise<void> {
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    await client.unarchiveThread(threadId);
  }

  async startThread(options: StartThreadOptions): Promise<ThreadSessionState> {
    const profileId = this.resolveProfileId(options.scopeId);
    const client = await this.ensureProfileClient(profileId);
    const runtime = this.getRuntime(profileId)!;
    return client.startThread({
      cwd: options.cwd,
      approvalPolicy: options.approvalPolicy,
      sandboxMode: options.sandboxMode,
      model: options.model ?? runtime.profile.defaultModel,
      serviceTier: options.serviceTier,
    });
  }

  async resumeThread(options: ResumeThreadOptions): Promise<ThreadSessionState> {
    const client = await this.ensureProfileClient(this.resolveProfileId(options.scopeId));
    return client.resumeThread({ threadId: options.threadId });
  }

  async revealThread(threadId: string, scopeId?: string | null): Promise<void> {
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    await client.revealThread(threadId);
  }

  async getGoal(input: { scopeId: string; threadId: string }): Promise<ThreadGoal | null> {
    const client = await this.ensureProfileClient(this.resolveProfileId(input.scopeId));
    return client.getGoal(input.threadId);
  }

  async configureGoal(settings: GoalSettings): Promise<void> {
    const profileId = this.resolveProfileId(settings.scopeId);
    const client = await this.ensureProfileClient(profileId);
    await client.configureGoal({ ...settings, model: settings.model ?? this.getRuntime(profileId)!.profile.defaultModel });
  }

  async setGoal(input: {
    scopeId: string;
    threadId: string;
    objective?: string | null;
    status?: ThreadGoalStatus | null;
    tokenBudget?: number | null;
  }): Promise<ThreadGoal> {
    const { scopeId, ...options } = input;
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    return client.setGoal(options);
  }

  async clearGoal(input: { scopeId: string; threadId: string }): Promise<boolean> {
    const client = await this.ensureProfileClient(this.resolveProfileId(input.scopeId));
    return client.clearGoal(input.threadId);
  }

  async startTurn(options: StartTurnOptions): Promise<TurnStartResult> {
    const profileId = this.resolveProfileId(options.scopeId);
    const client = await this.ensureProfileClient(profileId);
    const runtime = this.getRuntime(profileId)!;
    const request: StartTurnOptions = {
      threadId: options.threadId,
      input: options.input,
      approvalPolicy: options.approvalPolicy,
      sandboxMode: options.sandboxMode,
      cwd: options.cwd,
      model: options.model ?? runtime.profile.defaultModel,
      serviceTier: options.serviceTier,
      effort: options.effort,
      modelVariant: options.modelVariant ?? null,
      collaborationMode: options.collaborationMode,
      geminiApprovalMode: options.geminiApprovalMode ?? null,
      developerInstructions: options.developerInstructions,
      scopeId: options.scopeId ?? null,
    };
    return client.startTurn(request);
  }

  async startReview(options: StartReviewOptions): Promise<ReviewStartResult> {
    const client = await this.ensureProfileClient(this.resolveProfileId(options.scopeId));
    return client.startReview(options);
  }

  async steerTurn(options: SteerTurnOptions): Promise<TurnSteerResult> {
    const client = await this.ensureProfileClient(this.resolveProfileId(options.scopeId));
    return client.steerTurn(options);
  }

  async interruptTurn(threadId: string, turnId: string, scopeId?: string | null): Promise<void> {
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    await client.interruptTurn(threadId, turnId);
  }

  isServerRequestPending(requestId: string, scopeId?: string): boolean {
    const entry = this.pendingRequests.get(requestId);
    return Boolean(entry && (!scopeId || entry.profileId === this.resolveProfileId(scopeId)));
  }

  private takeRequest(requestId: string | number, scopeId?: string | null): PendingRequest {
    const key = String(requestId);
    const entry = this.pendingRequests.get(key);
    if (!entry || !this.isServerRequestPending(key, scopeId ?? undefined)) {
      throw new Error('The Codex request is no longer active for this profile');
    }
    this.pendingRequests.delete(key);
    return entry;
  }

  async respond(requestId: string | number, result: unknown, scopeId?: string | null): Promise<void> {
    const entry = this.takeRequest(requestId, scopeId);
    await this.getClient(entry.profileId).respond(entry.id, result);
  }

  async respondError(requestId: string | number, message: string, scopeId?: string | null): Promise<void> {
    const entry = this.takeRequest(requestId, scopeId);
    await this.getClient(entry.profileId).respondError(entry.id, message);
  }

  async listModels(scopeId?: string | null): Promise<ModelInfo[]> {
    const client = await this.ensureProfileClient(this.resolveProfileId(scopeId));
    return client.listModels();
  }

  private resolveProfileId(scopeId?: string | null): string {
    const resolved = this.resolveProfileIdForScope(scopeId ?? null);
    return this.profiles.has(resolved) ? resolved : this.defaultProfileId;
  }

  private getClient(profileId: string): CodexAppClient {
    const client = this.getRuntime(profileId)?.client ?? this.profiles.values().next().value?.client ?? null;
    if (!client) {
      throw new Error('No Codex provider profiles configured');
    }
    return client;
  }

  private getRuntime(profileId: string): ProfileRuntime | null {
    return this.profiles.get(profileId) ?? null;
  }

  private async ensureProfileClient(profileId: string): Promise<CodexAppClient> {
    const client = this.getClient(profileId);
    await this.ensureStarted(profileId, client);
    return client;
  }

  private async ensureStarted(profileId: string, client: CodexAppClient): Promise<void> {
    if (client.isConnected()) {
      return;
    }
    await client.start();
  }

  private retireRequests(profileId: string, matches: (request: PendingRequest) => boolean): void {
    for (const [requestId, request] of this.pendingRequests) {
      if (request.profileId !== profileId || !matches(request)) continue;
      this.pendingRequests.delete(requestId);
      this.emit('notification', {
        method: 'serverRequest/resolved',
        params: { profileId, requestId, threadId: request.threadId },
      });
    }
  }

  private retireProfile(profileId: string): void {
    this.retireRequests(profileId, () => true);
    this.emit('notification', { method: 'bridge/profile_disconnected', params: { profileId } });
  }

  private createClient(profile: CodexProviderProfileConfig): CodexAppClient {
    const client = new CodexAppClient(
      profile.cliBin,
      this.launchCommand,
      this.autolaunch,
      this.logger,
      this.platform,
      profile.modelCatalog,
      profile.modelCatalogMode ?? 'merge',
    );
    client.on('notification', (message: EngineNotification) => {
      if (message.method === 'serverRequest/resolved') {
        this.retireRequests(profile.id, (request) =>
          request.id === message.params?.requestId && request.threadId === message.params?.threadId);
        return;
      }
      if (message.method === 'turn/completed') {
        this.retireRequests(profile.id, (request) =>
          request.turnId === message.params?.turn?.id && request.threadId === message.params?.threadId);
      }
      this.emit('notification', annotateProfileMessage(message, profile.id));
    });
    client.on('serverRequest', (message: EngineServerRequest) => {
      const id = randomUUID();
      this.pendingRequests.set(id, {
        profileId: profile.id,
        id: message.id,
        threadId: message.params?.threadId,
        turnId: message.params?.turnId,
      });
      this.emit('serverRequest', annotateProfileMessage({ ...message, id }, profile.id));
    });
    client.on('connected', () => {
      this.connectedProfiles.add(profile.id);
      this.userAgent = client.getUserAgent() ?? this.userAgent;
      if (this.connectedProfiles.size === 1) {
        this.emit('connected');
      }
    });
    client.on('disconnected', () => {
      this.retireProfile(profile.id);
      const hadProfile = this.connectedProfiles.delete(profile.id);
      if (hadProfile && this.connectedProfiles.size === 0) {
        this.emit('disconnected');
      }
    });
    return client;
  }
}

function annotateProfileMessage<T extends EngineNotification | EngineServerRequest>(message: T, profileId: string): T {
  const params = message.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return message;
  }
  return {
    ...message,
    params: {
      ...params,
      profileId,
    },
  };
}

export function createCodexEngineProvider(
  config: Pick<
    AppConfig,
    'codexProviderProfiles' | 'codexDefaultProviderProfileId' | 'codexAppLaunchCmd' | 'codexAppAutolaunch' | 'platform'
  >,
  logger: Logger,
  resolveProfileIdForScope: (scopeId?: string | null) => string,
): CodexEngineProvider {
  return new CodexEngineProvider(
    config.codexProviderProfiles,
    config.codexDefaultProviderProfileId,
    resolveProfileIdForScope,
    config.codexAppLaunchCmd,
    config.codexAppAutolaunch,
    logger,
    config.platform?.os,
  );
}
