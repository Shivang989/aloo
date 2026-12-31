import fs from "fs";
import os from "os";
import path from "path";
import { Client, auth } from "cassandra-driver";
import { CircuitBreaker } from "../../resilience/circuit-breaker";
import { logger } from "../../observability/logger";

export type CassandraConnectionMode = "astra" | "cassandra";
export type AstraAuthSource =
  | "astra_token"
  | "astra_client_credentials"
  | "plain_credentials"
  | "none";

export interface CassandraConfig {
  mode?: CassandraConnectionMode;
  contactPoints?: string[];
  port?: number;
  localDc?: string;
  keyspace: string;
  username?: string;
  password?: string;
  // Astra DB Secure Connect Bundle options
  secureConnectBundle?: string;
  secureConnectBundleBase64?: string;
  token?: string;
  clientId?: string;
  clientSecret?: string;
  scbTempDir?: string;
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

export type CassandraClientFactory = (
  cfg: CassandraConfig,
  resolved: ResolvedCassandraConnection
) => CassandraClientLike;

export interface ResolvedCassandraConnection {
  mode: CassandraConnectionMode;
  keyspace: string;
  secureConnectBundlePath?: string;
  contactPoints?: string[];
  port?: number;
  localDc?: string;
  authUsername?: string;
  authPassword?: string;
  authSource: AstraAuthSource;
  materializedTempDir?: string;
}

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

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function isZipBuffer(buf: Buffer): boolean {
  return buf.byteLength >= 22 && buf[0] === 0x50 && buf[1] === 0x4b;
}

export function resolveCassandraAuth(cfg: CassandraConfig): {
  username?: string;
  password?: string;
  authSource: AstraAuthSource;
} {
  const token = (cfg.token || "").trim();
  if (token) {
    return { username: "token", password: token, authSource: "astra_token" };
  }
  const clientId = (cfg.clientId || "").trim();
  const clientSecret = (cfg.clientSecret || "").trim();
  if (clientId && clientSecret) {
    return {
      username: clientId,
      password: clientSecret,
      authSource: "astra_client_credentials",
    };
  }
  const username = (cfg.username || "").trim();
  const password = (cfg.password || "").trim();
  if (username && password) {
    return { username, password, authSource: "plain_credentials" };
  }
  return { authSource: "none" };
}

export function isAstraConfig(cfg: CassandraConfig): boolean {
  return (
    cfg.mode === "astra" ||
    Boolean((cfg.secureConnectBundle || "").trim()) ||
    Boolean((cfg.secureConnectBundleBase64 || "").trim())
  );
}

function materializeScbFromBase64(
  rawBase64: string,
  baseTempDir?: string
): { tempDir: string; filePath: string } {
  const cleaned = rawBase64.replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    throw new Error("ASTRA_DB_SECURE_CONNECT_BUNDLE_BASE64 is not valid base64.");
  }
  const buf = Buffer.from(cleaned, "base64");
  if (!isZipBuffer(buf)) {
    throw new Error("ASTRA_DB_SECURE_CONNECT_BUNDLE_BASE64 does not decode to a valid zip archive.");
  }
  const tempDir = fs.mkdtempSync(path.join(baseTempDir || os.tmpdir(), "aloo-astra-scb-"));
  fs.chmodSync(tempDir, 0o700);
  const filePath = path.join(tempDir, "secure-connect.zip");
  fs.writeFileSync(filePath, buf, { mode: 0o600 });
  return { tempDir, filePath };
}

function validateScbFilePath(rawPath: string): string {
  const resolved = path.resolve(expandHomePath(rawPath));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Astra Secure Connect Bundle file not found at configured path.`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size < 22) {
    throw new Error("Astra Secure Connect Bundle path is not a valid non-empty file.");
  }
  const fd = fs.openSync(resolved, "r");
  try {
    const header = Buffer.alloc(22);
    fs.readSync(fd, header, 0, 22, 0);
    if (!isZipBuffer(header)) {
      throw new Error("Astra Secure Connect Bundle file is not a valid zip archive.");
    }
  } finally {
    fs.closeSync(fd);
  }
  return resolved;
}

export function resolveCassandraConnection(
  cfg: CassandraConfig,
  options: { materializeBundle?: boolean } = {}
): ResolvedCassandraConnection {
  const keyspace = (cfg.keyspace || "").trim();
  if (!keyspace) {
    throw new Error("Cassandra/Astra keyspace must be non-empty.");
  }
  const creds = resolveCassandraAuth(cfg);

  if (isAstraConfig(cfg)) {
    if (creds.authSource === "none") {
      throw new Error(
        "Astra DB requires ASTRA_DB_TOKEN or ASTRA_DB_CLIENT_ID + ASTRA_DB_CLIENT_SECRET."
      );
    }
    const scbPathRaw = (cfg.secureConnectBundle || "").trim();
    const scbB64Raw = (cfg.secureConnectBundleBase64 || "").trim();
    if (!scbPathRaw && !scbB64Raw) {
      throw new Error(
        "Astra DB requires ASTRA_DB_SECURE_CONNECT_BUNDLE or ASTRA_DB_SECURE_CONNECT_BUNDLE_BASE64."
      );
    }

    let secureConnectBundlePath: string | undefined;
    let materializedTempDir: string | undefined;

    if (options.materializeBundle !== false) {
      if (scbPathRaw) {
        secureConnectBundlePath = validateScbFilePath(scbPathRaw);
      } else {
        const mat = materializeScbFromBase64(scbB64Raw, cfg.scbTempDir);
        secureConnectBundlePath = mat.filePath;
        materializedTempDir = mat.tempDir;
      }
    }

    return {
      mode: "astra",
      keyspace,
      secureConnectBundlePath,
      authUsername: creds.username,
      authPassword: creds.password,
      authSource: creds.authSource,
      materializedTempDir,
    };
  }

  const contactPoints = (cfg.contactPoints || []).map((s) => s.trim()).filter(Boolean);
  if (contactPoints.length === 0) {
    throw new Error("CassandraParentClient requires at least one contactPoint.");
  }
  const localDc = (cfg.localDc || "").trim();
  if (!localDc) {
    throw new Error("CassandraParentClient requires localDc in standard Cassandra mode.");
  }
  return {
    mode: "cassandra",
    keyspace,
    contactPoints,
    port: cfg.port ?? 9042,
    localDc,
    authUsername: creds.username,
    authPassword: creds.password,
    authSource: creds.authSource,
  };
}

function buildDriverOptions(resolved: ResolvedCassandraConnection) {
  const authProvider =
    resolved.authUsername && resolved.authPassword
      ? new auth.PlainTextAuthProvider(resolved.authUsername, resolved.authPassword)
      : undefined;

  if (resolved.mode === "astra") {
    if (!resolved.secureConnectBundlePath) {
      throw new Error("Resolved Astra connection is missing secureConnectBundlePath.");
    }
    // Omit contactPoints/localDataCenter/protocolOptions so cassandra-driver uses SCB config.
    return {
      cloud: { secureConnectBundle: resolved.secureConnectBundlePath },
      keyspace: resolved.keyspace,
      authProvider,
    };
  }

  return {
    contactPoints: resolved.contactPoints!,
    localDataCenter: resolved.localDc!,
    keyspace: resolved.keyspace,
    protocolOptions: { port: resolved.port ?? 9042 },
    authProvider,
  };
}

function sanitizeErrorMessage(err: unknown, cfg: CassandraConfig): string {
  let msg = err instanceof Error ? err.message : String(err ?? "");
  for (const s of [cfg.token, cfg.clientSecret, cfg.password, cfg.secureConnectBundleBase64]) {
    const val = (s || "").trim();
    if (val.length >= 6) msg = msg.split(val).join("[REDACTED]");
  }
  return msg.replace(/AstraCS:[A-Za-z0-9._-]+/g, "AstraCS:[REDACTED]");
}

export class CassandraParentUnavailableError extends Error {
  constructor(reason: string) {
    super(`Cassandra Parent unavailable (${reason})`);
    this.name = "CassandraParentUnavailableError";
  }
}

export class CassandraParentClient {
  private readonly cfg: CassandraConfig;
  private readonly mode: CassandraConnectionMode;
  private readonly factory: CassandraClientFactory;
  private readonly circuit: CircuitBreaker;
  private client: CassandraClientLike | null = null;
  private materializedTempDir: string | null = null;
  private authSource: AstraAuthSource = "none";
  private state: "connected" | "degraded" | "uninitialized" = "uninitialized";

  constructor(cfg: CassandraConfig, factory?: CassandraClientFactory) {
    // Validate configuration upfront without materializing temp files until init()
    const preflight = resolveCassandraConnection(cfg, { materializeBundle: false });
    this.cfg = cfg;
    this.mode = preflight.mode;
    this.authSource = preflight.authSource;
    this.circuit = new CircuitBreaker({
      name: preflight.mode === "astra" ? "astra_db_parent" : "cassandra_parent",
      failureThreshold: 3,
      resetTimeoutMs: 20_000,
      maxHalfOpenProbes: 1,
    });
    this.factory = factory ?? ((_c, resolved) => new Client(buildDriverOptions(resolved)));
  }

  private cleanupMaterializedScb(): void {
    if (!this.materializedTempDir) return;
    const dir = this.materializedTempDir;
    this.materializedTempDir = null;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on shutdown
    }
  }

  public async init(): Promise<void> {
    if (!this.client) {
      const resolved = resolveCassandraConnection(this.cfg, { materializeBundle: true });
      this.materializedTempDir = resolved.materializedTempDir ?? null;
      this.authSource = resolved.authSource;
      this.client = this.factory(this.cfg, resolved);
    }
    try {
      await this.client.connect();
      await this.client.execute("SELECT key FROM system.local", [], { prepare: false });
      this.circuit.recordSuccess();
      this.state = "connected";
    } catch (err) {
      const safeErr = new Error(sanitizeErrorMessage(err, this.cfg));
      this.circuit.recordFailure(safeErr);
      this.state = "degraded";
      logger.warn("cassandra_parent_init_failed", {
        mode: this.mode,
        keyspace: this.cfg.keyspace,
        error: safeErr,
      });
      await this.client.shutdown().catch(() => undefined);
      this.client = null;
      this.cleanupMaterializedScb();
      throw safeErr;
    }
  }

  public getHealthSnapshot(): {
    mode: CassandraConnectionMode;
    state: "connected" | "degraded" | "uninitialized";
    keyspace: string;
    authSource: AstraAuthSource;
    circuit: ReturnType<CircuitBreaker["getSnapshot"]>;
  } {
    return {
      mode: this.mode,
      state: this.state,
      keyspace: this.cfg.keyspace,
      authSource: this.authSource,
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
      const safeErr = new Error(sanitizeErrorMessage(err, this.cfg));
      this.circuit.recordFailure(safeErr);
      this.state = "degraded";
      throw safeErr;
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

  public async listKeyspaceTables(): Promise<string[]> {
    const res = await this.exec(
      "SELECT table_name FROM system_schema.tables WHERE keyspace_name = ?",
      [this.cfg.keyspace],
      true
    );
    return res.rows.map((r) => String(r.table_name ?? "")).filter(Boolean).sort();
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
    try {
      if (this.client) {
        const c = this.client;
        this.client = null;
        this.state = "uninitialized";
        await c.shutdown().catch(() => undefined);
      }
    } finally {
      this.cleanupMaterializedScb();
    }
  }
}
