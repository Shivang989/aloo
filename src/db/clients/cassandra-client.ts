import { Client, auth } from "cassandra-driver";
import { CircuitBreaker } from "../../resilience/circuit-breaker";
import { logger } from "../../observability/logger";

export interface CassandraConfig {
  contactPoints: string[];
  port?: number;
  localDc: string;
  keyspace: string;
  username?: string;
  password?: string;
}

export interface CassandraClientLike {
  connect(): Promise<unknown>;
  execute(
    query: string,
    params?: any[],
    options?: { prepare?: boolean }
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
  shutdown(): Promise<unknown>;
}

export type CassandraClientFactory = (cfg: CassandraConfig) => CassandraClientLike;

export interface EconomyTxHistoryRecord {
  userId: number;
  createdAt: number;
  originShardId: number;
  txId: number;
  txType: string;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  referenceId?: string | null;
  payloadSha256?: string | null;
  archivedAt?: number;
}

export interface BroadcastLogHistoryRecord {
  campaignId: string;
  createdAt: number;
  originShardId: number;
  logId: number;
  destinationId: number;
  event: string;
  detail?: string | null;
  archivedAt?: number;
}

export interface OwnerAuditHistoryRecord {
  targetUserId: number;
  createdAt: number;
  originShardId: number;
  auditId: number;
  ownerId: number;
  action: string;
  amount?: number | null;
  beforeValue?: string | null;
  afterValue?: string | null;
  referenceId?: string | null;
  archivedAt?: number;
}

export interface AppEventHistoryRecord {
  eventDate: string;
  eventType: string;
  eventTs: number;
  eventId: string;
  originShardId: number;
  entityType: string;
  entityId: string;
  payloadJson: string;
}

export interface LeaderboardSnapshotRecord {
  boardType: string;
  snapshotDate: string;
  rank: number;
  userId: number;
  firstName: string | null;
  score: number;
  capturedAt: number;
  partial: boolean;
}

export function toYyyymm(epochSec: number): number {
  const d = new Date(epochSec * 1000);
  return d.getUTCFullYear() * 100 + (d.getUTCMonth() + 1);
}

export function toDayBucket(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function toSafeNumber(val: unknown): number {
  if (typeof val === "number") return val;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string") {
    const parsed = Number.parseInt(val, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (
    val &&
    typeof val === "object" &&
    "toNumber" in val &&
    typeof (val as { toNumber: unknown }).toNumber === "function"
  ) {
    return (val as { toNumber: () => number }).toNumber();
  }
  return 0;
}

export class CassandraParentUnavailableError extends Error {
  constructor(reason: string) {
    super(`Cassandra Parent unavailable (${reason})`);
    this.name = "CassandraParentUnavailableError";
  }
}

export class CassandraParentClient {
  private readonly cfg: CassandraConfig;
  private readonly factory: CassandraClientFactory;
  private readonly circuit: CircuitBreaker;
  private client: CassandraClientLike | null = null;
  private state: "connected" | "degraded" | "uninitialized" = "uninitialized";

  constructor(cfg: CassandraConfig, factory?: CassandraClientFactory) {
    if (cfg.contactPoints.length === 0) {
      throw new Error("CassandraParentClient requires at least one contactPoint.");
    }
    this.cfg = cfg;
    this.circuit = new CircuitBreaker({
      name: "cassandra_parent",
      failureThreshold: 3,
      resetTimeoutMs: 20_000,
      maxHalfOpenProbes: 1,
    });
    this.factory =
      factory ??
      ((c) => {
        const hasAuth = Boolean(c.username && c.password);
        return new Client({
          contactPoints: c.contactPoints,
          localDataCenter: c.localDc,
          keyspace: c.keyspace,
          protocolOptions: { port: c.port ?? 9042 },
          authProvider: hasAuth
            ? new auth.PlainTextAuthProvider(c.username!, c.password!)
            : undefined,
        });
      });
  }

  public async init(): Promise<void> {
    if (!this.client) {
      this.client = this.factory(this.cfg);
    }
    try {
      await this.client.connect();
      await this.client.execute("SELECT key FROM system.local", [], { prepare: false });
      this.circuit.recordSuccess();
      this.state = "connected";
    } catch (err) {
      this.circuit.recordFailure(err);
      this.state = "degraded";
      logger.warn("cassandra_parent_init_failed", { error: err });
      throw err;
    }
  }

  public getHealthSnapshot(): {
    state: "connected" | "degraded" | "uninitialized";
    keyspace: string;
    circuit: ReturnType<CircuitBreaker["getSnapshot"]>;
  } {
    return {
      state: this.state,
      keyspace: this.cfg.keyspace,
      circuit: this.circuit.getSnapshot(),
    };
  }

  private async exec(
    query: string,
    params: any[] = [],
    prepare: boolean = true
  ): Promise<{ rows: Array<Record<string, unknown>> }> {
    if (!this.client) {
      throw new CassandraParentUnavailableError("not_initialized");
    }
    if (!this.circuit.tryAcquireProbe()) {
      this.state = "degraded";
      throw new CassandraParentUnavailableError("circuit_open");
    }
    try {
      const res = await this.client.execute(query, params, { prepare });
      this.circuit.recordSuccess();
      this.state = "connected";
      return res;
    } catch (err) {
      this.circuit.recordFailure(err);
      this.state = "degraded";
      throw err;
    }
  }

  public async ping(): Promise<boolean> {
    try {
      await this.exec("SELECT key FROM system.local", [], false);
      return true;
    } catch {
      return false;
    }
  }

  public async insertEconomyTxHistory(rec: EconomyTxHistoryRecord): Promise<void> {
    const yyyymm = toYyyymm(rec.createdAt);
    const archivedAt = rec.archivedAt ?? Math.floor(Date.now() / 1000);
    await this.exec(
      `INSERT INTO economy_tx_by_user_month (
         user_id, yyyymm, created_at, origin_shard_id, tx_id, tx_type,
         amount, balance_before, balance_after, reference_id, payload_sha256, archived_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        rec.userId,
        yyyymm,
        rec.createdAt,
        rec.originShardId,
        rec.txId,
        rec.txType,
        rec.amount,
        rec.balanceBefore,
        rec.balanceAfter,
        rec.referenceId ?? null,
        rec.payloadSha256 ?? null,
        archivedAt,
      ]
    );
  }

  public async queryEconomyTxHistory(
    userId: number,
    yyyymm: number,
    limit: number = 50
  ): Promise<EconomyTxHistoryRecord[]> {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const res = await this.exec(
      `SELECT user_id, created_at, origin_shard_id, tx_id, tx_type, amount,
              balance_before, balance_after, reference_id, payload_sha256, archived_at
       FROM economy_tx_by_user_month
       WHERE user_id = ? AND yyyymm = ?
       LIMIT ?`,
      [userId, yyyymm, safeLimit]
    );
    return res.rows.map((r) => ({
      userId: toSafeNumber(r.user_id),
      createdAt: toSafeNumber(r.created_at),
      originShardId: toSafeNumber(r.origin_shard_id),
      txId: toSafeNumber(r.tx_id),
      txType: String(r.tx_type ?? ""),
      amount: toSafeNumber(r.amount),
      balanceBefore: toSafeNumber(r.balance_before),
      balanceAfter: toSafeNumber(r.balance_after),
      referenceId: r.reference_id === null || r.reference_id === undefined ? null : String(r.reference_id),
      payloadSha256:
        r.payload_sha256 === null || r.payload_sha256 === undefined ? null : String(r.payload_sha256),
      archivedAt: toSafeNumber(r.archived_at),
    }));
  }

  public async insertBroadcastLogHistory(rec: BroadcastLogHistoryRecord): Promise<void> {
    const dayBucket = toDayBucket(rec.createdAt);
    const archivedAt = rec.archivedAt ?? Math.floor(Date.now() / 1000);
    await this.exec(
      `INSERT INTO broadcast_logs_by_campaign (
         campaign_id, day_bucket, created_at, origin_shard_id, log_id,
         destination_id, event, detail, archived_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        rec.campaignId,
        dayBucket,
        rec.createdAt,
        rec.originShardId,
        rec.logId,
        rec.destinationId,
        rec.event,
        rec.detail ?? null,
        archivedAt,
      ]
    );
  }

  public async queryBroadcastLogsByCampaign(
    campaignId: string,
    dayBucket: string,
    limit: number = 100
  ): Promise<BroadcastLogHistoryRecord[]> {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const res = await this.exec(
      `SELECT campaign_id, created_at, origin_shard_id, log_id, destination_id,
              event, detail, archived_at
       FROM broadcast_logs_by_campaign
       WHERE campaign_id = ? AND day_bucket = ?
       LIMIT ?`,
      [campaignId, dayBucket, safeLimit]
    );
    return res.rows.map((r) => ({
      campaignId: String(r.campaign_id ?? ""),
      createdAt: toSafeNumber(r.created_at),
      originShardId: toSafeNumber(r.origin_shard_id),
      logId: toSafeNumber(r.log_id),
      destinationId: toSafeNumber(r.destination_id),
      event: String(r.event ?? ""),
      detail: r.detail === null || r.detail === undefined ? null : String(r.detail),
      archivedAt: toSafeNumber(r.archived_at),
    }));
  }

  public async insertOwnerAuditHistory(rec: OwnerAuditHistoryRecord): Promise<void> {
    const yyyymm = toYyyymm(rec.createdAt);
    const archivedAt = rec.archivedAt ?? Math.floor(Date.now() / 1000);
    await this.exec(
      `INSERT INTO owner_audit_by_target_month (
         target_user_id, yyyymm, created_at, origin_shard_id, audit_id, owner_id,
         action, amount, before_value, after_value, reference_id, archived_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        rec.targetUserId,
        yyyymm,
        rec.createdAt,
        rec.originShardId,
        rec.auditId,
        rec.ownerId,
        rec.action,
        rec.amount ?? null,
        rec.beforeValue ?? null,
        rec.afterValue ?? null,
        rec.referenceId ?? null,
        archivedAt,
      ]
    );
  }

  public async insertAppEvent(rec: AppEventHistoryRecord): Promise<void> {
    await this.exec(
      `INSERT INTO app_events_by_day_type (
         event_date, event_type, event_ts, event_id, origin_shard_id,
         entity_type, entity_id, payload_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        rec.eventDate,
        rec.eventType,
        rec.eventTs,
        rec.eventId,
        rec.originShardId,
        rec.entityType,
        rec.entityId,
        rec.payloadJson,
      ]
    );
  }

  public async queryAppEvents(
    eventDate: string,
    eventType: string,
    limit: number = 100
  ): Promise<AppEventHistoryRecord[]> {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const res = await this.exec(
      `SELECT event_date, event_type, event_ts, event_id, origin_shard_id,
              entity_type, entity_id, payload_json
       FROM app_events_by_day_type
       WHERE event_date = ? AND event_type = ?
       LIMIT ?`,
      [eventDate, eventType, safeLimit]
    );
    return res.rows.map((r) => ({
      eventDate: String(r.event_date ?? ""),
      eventType: String(r.event_type ?? ""),
      eventTs: toSafeNumber(r.event_ts),
      eventId: String(r.event_id ?? ""),
      originShardId: toSafeNumber(r.origin_shard_id),
      entityType: String(r.entity_type ?? ""),
      entityId: String(r.entity_id ?? ""),
      payloadJson: String(r.payload_json ?? "{}"),
    }));
  }

  public async insertLeaderboardSnapshot(rec: LeaderboardSnapshotRecord): Promise<void> {
    await this.exec(
      `INSERT INTO leaderboard_snapshots (
         board_type, snapshot_date, rank, user_id, first_name, score, captured_at, partial
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        rec.boardType,
        rec.snapshotDate,
        rec.rank,
        rec.userId,
        rec.firstName,
        rec.score,
        rec.capturedAt,
        rec.partial,
      ]
    );
  }

  public async queryLeaderboardSnapshot(
    boardType: string,
    snapshotDate: string,
    limit: number = 20
  ): Promise<LeaderboardSnapshotRecord[]> {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const res = await this.exec(
      `SELECT board_type, snapshot_date, rank, user_id, first_name, score, captured_at, partial
       FROM leaderboard_snapshots
       WHERE board_type = ? AND snapshot_date = ?
       LIMIT ?`,
      [boardType, snapshotDate, safeLimit]
    );
    return res.rows.map((r) => ({
      boardType: String(r.board_type ?? ""),
      snapshotDate: String(r.snapshot_date ?? ""),
      rank: toSafeNumber(r.rank),
      userId: toSafeNumber(r.user_id),
      firstName: r.first_name === null || r.first_name === undefined ? null : String(r.first_name),
      score: toSafeNumber(r.score),
      capturedAt: toSafeNumber(r.captured_at),
      partial: Boolean(r.partial),
    }));
  }

  public async close(): Promise<void> {
    if (!this.client) return;
    const c = this.client;
    this.client = null;
    this.state = "uninitialized";
    await c.shutdown().catch(() => undefined);
  }
}
