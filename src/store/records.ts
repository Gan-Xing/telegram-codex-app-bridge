export interface ActiveTurnPreviewRecord {
  turnId: string;
  scopeId: string;
  threadId: string;
  messageId: number;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadHistoryPreviewRecord {
  scopeId: string;
  threadId: string;
  messageId: number;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadGoalCardRecord {
  scopeId: string;
  providerProfileId: string;
  threadId: string;
  messageId: number | null;
  objective: string | null;
  status: string | null;
  tokenBudget: number | null;
  tokensUsed: number | null;
  timeUsedSeconds: number | null;
  createdAt: string | null;
  updatedAt: string | null;
  renderedAt: number;
}

export interface HistoricalCleanupOptions {
  maxResolvedAgeMs: number;
  maxResolvedPlanSessionsPerChat: number;
}

export interface HistoricalCleanupResult {
  deletedPlanSessions: number;
  deletedPlanSnapshots: number;
  deletedPendingApprovals: number;
  deletedPendingUserInputs: number;
  deletedPendingUserInputMessages: number;
  deletedPendingAttachmentBatches: number;
  deletedQueuedTurnInputs: number;
}
