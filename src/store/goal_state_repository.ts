import type { ThreadGoalCardRecord } from './records.js';
import type { SqliteDatabase } from './sqlite.js';
import type { SqliteRow } from './shared.js';

export class GoalStateRepository {
  constructor(private readonly db: SqliteDatabase) {}

  saveGoalCard(record: ThreadGoalCardRecord): void {
    this.db.prepare(`
      INSERT INTO thread_goal_cards (
        scope_id, provider_profile_id, thread_id, message_id, objective, status,
        token_budget, tokens_used, time_used_seconds, created_at, updated_at, rendered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id, provider_profile_id, thread_id) DO UPDATE SET
        message_id = excluded.message_id,
        objective = excluded.objective,
        status = excluded.status,
        token_budget = excluded.token_budget,
        tokens_used = excluded.tokens_used,
        time_used_seconds = excluded.time_used_seconds,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        rendered_at = excluded.rendered_at
    `).run(
      record.scopeId,
      record.providerProfileId,
      record.threadId,
      record.messageId,
      record.objective,
      record.status,
      record.tokenBudget,
      record.tokensUsed,
      record.timeUsedSeconds,
      record.createdAt,
      record.updatedAt,
      record.renderedAt,
    );
  }

  getGoalCard(scopeId: string, providerProfileId: string, threadId: string): ThreadGoalCardRecord | null {
    const row = this.db.prepare(`
      SELECT *
      FROM thread_goal_cards
      WHERE scope_id = ? AND provider_profile_id = ? AND thread_id = ?
    `).get(scopeId, providerProfileId, threadId) as SqliteRow | undefined;
    return row ? this.mapGoalCard(row) : null;
  }

  findGoalCardByThreadId(threadId: string, providerProfileId?: string | null): ThreadGoalCardRecord | null {
    const row = providerProfileId
      ? this.db.prepare(`
        SELECT *
        FROM thread_goal_cards
        WHERE thread_id = ? AND provider_profile_id = ?
        ORDER BY rendered_at DESC
        LIMIT 1
      `).get(threadId, providerProfileId) as SqliteRow | undefined
      : this.db.prepare(`
        SELECT *
        FROM thread_goal_cards
        WHERE thread_id = ?
        ORDER BY rendered_at DESC
        LIMIT 1
      `).get(threadId) as SqliteRow | undefined;
    return row ? this.mapGoalCard(row) : null;
  }

  removeGoalCard(scopeId: string, providerProfileId: string, threadId: string): void {
    this.db.prepare(`
      DELETE FROM thread_goal_cards
      WHERE scope_id = ? AND provider_profile_id = ? AND thread_id = ?
    `).run(scopeId, providerProfileId, threadId);
  }

  private mapGoalCard(row: SqliteRow): ThreadGoalCardRecord {
    return {
      scopeId: String(row.scope_id),
      providerProfileId: String(row.provider_profile_id),
      threadId: String(row.thread_id),
      messageId: row.message_id === null ? null : Number(row.message_id),
      objective: row.objective === null ? null : String(row.objective),
      status: row.status === null ? null : String(row.status),
      tokenBudget: row.token_budget === null ? null : Number(row.token_budget),
      tokensUsed: row.tokens_used === null ? null : Number(row.tokens_used),
      timeUsedSeconds: row.time_used_seconds === null ? null : Number(row.time_used_seconds),
      createdAt: row.created_at === null ? null : String(row.created_at),
      updatedAt: row.updated_at === null ? null : String(row.updated_at),
      renderedAt: Number(row.rendered_at),
    };
  }
}
