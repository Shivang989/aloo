import { PostgresShardRouter } from "../router/postgres-router";
import type { PgPoolLike } from "../clients/postgres-pool";

export interface FanOutOptions {
  timeoutMs?: number;
  concurrency?: number;
}

export interface FanOutResult<T> {
  values: Array<{ shardId: number; value: T }>;
  failedShards: number[];
  partial: boolean;
  queriedShards: number;
  durationMs: number;
}

export interface LeaderboardEntry {
  userId: number;
  firstName: string | null;
  balance: number;
  kills: number;
  shardId: number;
}

export interface GlobalLeaderboardResult {
  entries: LeaderboardEntry[];
  partial: boolean;
  failedShards: number[];
  queriedShards: number;
  durationMs: number;
  fromCache: boolean;
}

export interface GlobalEconomyStatsResult {
  totalUsers: number;
  totalBalance: number;
  negativeBalanceUsers: number;
  partial: boolean;
  failedShards: number[];
  queriedShards: number;
  durationMs: number;
}

async function withTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  shardId: number
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Shard ${shardId} fan-out timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function fanOutAcrossShards<T>(
  shardIds: number[],
  task: (shardId: number) => Promise<T>,
  options: FanOutOptions = {}
): Promise<FanOutResult<T>> {
  const timeoutMs = Math.max(100, options.timeoutMs ?? 2_500);
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 8, shardIds.length || 1));
  const startedAt = Date.now();

  const values: Array<{ shardId: number; value: T }> = [];
  const failedShards: number[] = [];

  for (let i = 0; i < shardIds.length; i += concurrency) {
    const chunk = shardIds.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      chunk.map((shardId) =>
        withTimeout(() => task(shardId), timeoutMs, shardId).then((value) => ({
          shardId,
          value,
        }))
      )
    );
    for (let j = 0; j < settled.length; j++) {
      const item = settled[j];
      if (item.status === "fulfilled") {
        values.push(item.value);
      } else {
        failedShards.push(chunk[j]);
      }
    }
  }

  return {
    values,
    failedShards,
    partial: failedShards.length > 0,
    queriedShards: shardIds.length,
    durationMs: Date.now() - startedAt,
  };
}

export async function queryGlobalBalanceLeaderboard(
  pgRouter: PostgresShardRouter,
  options: FanOutOptions & {
    limit?: number;
    getCached?: () => Promise<GlobalLeaderboardResult | null>;
    setCached?: (value: GlobalLeaderboardResult) => Promise<void>;
  } = {}
): Promise<GlobalLeaderboardResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 10, 100));

  if (options.getCached) {
    const cached = await options.getCached();
    if (cached) {
      return { ...cached, fromCache: true };
    }
  }

  const shardIds = Array.from({ length: pgRouter.pool.shardCount }, (_, i) => i);
  const res = await fanOutAcrossShards<LeaderboardEntry[]>(
    shardIds,
    (shardId) =>
      pgRouter.pool.executeOnShard(shardId, async (pool: PgPoolLike) => {
        const q = await pool.query(
          "SELECT user_id, first_name, balance, kills FROM users ORDER BY balance DESC, user_id ASC LIMIT $1",
          [limit]
        );
        return q.rows.map((r) => ({
          userId: Number(r.user_id),
          firstName: r.first_name === null || r.first_name === undefined ? null : String(r.first_name),
          balance: Number(r.balance ?? 0),
          kills: Number(r.kills ?? 0),
          shardId,
        }));
      }),
    options
  );

  const merged = res.values
    .flatMap((v) => v.value)
    .sort((a, b) => (b.balance !== a.balance ? b.balance - a.balance : a.userId - b.userId))
    .slice(0, limit);

  const result: GlobalLeaderboardResult = {
    entries: merged,
    partial: res.partial,
    failedShards: res.failedShards,
    queriedShards: res.queriedShards,
    durationMs: res.durationMs,
    fromCache: false,
  };

  if (options.setCached && !result.partial) {
    await options.setCached(result);
  }
  return result;
}

export async function queryGlobalEconomyStats(
  pgRouter: PostgresShardRouter,
  options: FanOutOptions = {}
): Promise<GlobalEconomyStatsResult> {
  const shardIds = Array.from({ length: pgRouter.pool.shardCount }, (_, i) => i);
  const res = await fanOutAcrossShards(
    shardIds,
    (shardId) =>
      pgRouter.pool.executeOnShard(shardId, async (pool: PgPoolLike) => {
        const q = await pool.query(
          `SELECT COUNT(*)::int AS user_count,
                  COALESCE(SUM(balance), 0)::bigint AS total_balance,
                  COALESCE(SUM(CASE WHEN balance < 0 THEN 1 ELSE 0 END), 0)::int AS neg_count
           FROM users`
        );
        const row = q.rows[0] || {};
        return {
          userCount: Number(row.user_count ?? 0),
          totalBalance: Number(row.total_balance ?? 0),
          negCount: Number(row.neg_count ?? 0),
        };
      }),
    options
  );

  let totalUsers = 0;
  let totalBalance = 0;
  let negativeBalanceUsers = 0;
  for (const item of res.values) {
    totalUsers += item.value.userCount;
    totalBalance += item.value.totalBalance;
    negativeBalanceUsers += item.value.negCount;
  }

  return {
    totalUsers,
    totalBalance,
    negativeBalanceUsers,
    partial: res.partial,
    failedShards: res.failedShards,
    queriedShards: res.queriedShards,
    durationMs: res.durationMs,
  };
}
