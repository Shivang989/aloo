import type { PgPoolLike } from "../db/clients/postgres-pool";
import type { DataTier } from "../db/router/parent-router";

export type MigrationState =
  | "PENDING"
  | "COPYING"
  | "VERIFYING"
  | "CUTTING_OVER"
  | "COMPLETED"
  | "PRUNING"
  | "PRUNED"
  | "FAILED";

export interface StorageObjectRecord {
  objectId: string;
  ownerType: string;
  ownerId: string;
  storageLocation: string;
  bucket: string | null;
  sizeBytes: number;
  sha256: string;
  contentType: string | null;
  version: number;
  tier: DataTier;
  accessCountWindow: number;
  lastAccessAt: number | null;
  migrationStatus: string;
  telegramArchiveRef: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DdlmMigrationRecord {
  migrationId: string;
  entityType: string;
  entityId: string;
  sourceTier: "primary" | "parent";
  targetTier: "primary" | "parent";
  version: number;
  checksumSha256: string | null;
  rowCount: number | null;
  sizeBytes: number | null;
  state: MigrationState;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface StorageRegistryStore {
  upsertStorageObject(rec: StorageObjectRecord): Promise<void>;
  getStorageObject(objectId: string): Promise<StorageObjectRecord | null>;
  recordObjectAccess(objectId: string, delta: number, lastAccessAt: number): Promise<void>;
  updateObjectTier(
    objectId: string,
    tier: DataTier,
    migrationStatus: string,
    updatedAt: number
  ): Promise<void>;
  setTelegramArchiveRef(objectId: string, ref: string, updatedAt: number): Promise<void>;
  upsertMigration(rec: DdlmMigrationRecord): Promise<DdlmMigrationRecord>;
  getMigrationByKey(
    entityType: string,
    entityId: string,
    version: number,
    targetTier: "primary" | "parent"
  ): Promise<DdlmMigrationRecord | null>;
  updateMigrationState(params: {
    migrationId: string;
    state: MigrationState;
    checksumSha256?: string | null;
    rowCount?: number | null;
    sizeBytes?: number | null;
    attempts?: number;
    lastError?: string | null;
    updatedAt: number;
    completedAt?: number | null;
  }): Promise<void>;
}

function mapStorageRow(r: Record<string, unknown>): StorageObjectRecord {
  return {
    objectId: String(r.object_id),
    ownerType: String(r.owner_type),
    ownerId: String(r.owner_id),
    storageLocation: String(r.storage_location),
    bucket: r.bucket === null || r.bucket === undefined ? null : String(r.bucket),
    sizeBytes: Number(r.size_bytes ?? 0),
    sha256: String(r.sha256),
    contentType: r.content_type === null || r.content_type === undefined ? null : String(r.content_type),
    version: Number(r.version ?? 1),
    tier: String(r.tier) as DataTier,
    accessCountWindow: Number(r.access_count_window ?? 0),
    lastAccessAt: r.last_access_at === null || r.last_access_at === undefined ? null : Number(r.last_access_at),
    migrationStatus: String(r.migration_status ?? "idle"),
    telegramArchiveRef:
      r.telegram_archive_ref === null || r.telegram_archive_ref === undefined
        ? null
        : String(r.telegram_archive_ref),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapMigrationRow(r: Record<string, unknown>): DdlmMigrationRecord {
  return {
    migrationId: String(r.migration_id),
    entityType: String(r.entity_type),
    entityId: String(r.entity_id),
    sourceTier: String(r.source_tier) as "primary" | "parent",
    targetTier: String(r.target_tier) as "primary" | "parent",
    version: Number(r.version ?? 1),
    checksumSha256:
      r.checksum_sha256 === null || r.checksum_sha256 === undefined ? null : String(r.checksum_sha256),
    rowCount: r.row_count === null || r.row_count === undefined ? null : Number(r.row_count),
    sizeBytes: r.size_bytes === null || r.size_bytes === undefined ? null : Number(r.size_bytes),
    state: String(r.state) as MigrationState,
    attempts: Number(r.attempts ?? 0),
    lastError: r.last_error === null || r.last_error === undefined ? null : String(r.last_error),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    completedAt: r.completed_at === null || r.completed_at === undefined ? null : Number(r.completed_at),
  };
}

export class PostgresStorageRegistry implements StorageRegistryStore {
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  public async upsertStorageObject(rec: StorageObjectRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO storage_objects (
         object_id, owner_type, owner_id, storage_location, bucket, size_bytes,
         sha256, content_type, version, tier, access_count_window, last_access_at,
         migration_status, telegram_archive_ref, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (object_id) DO UPDATE SET
         storage_location = EXCLUDED.storage_location,
         bucket = EXCLUDED.bucket,
         size_bytes = EXCLUDED.size_bytes,
         sha256 = EXCLUDED.sha256,
         content_type = EXCLUDED.content_type,
         version = EXCLUDED.version,
         tier = EXCLUDED.tier,
         migration_status = EXCLUDED.migration_status,
         telegram_archive_ref = COALESCE(EXCLUDED.telegram_archive_ref, storage_objects.telegram_archive_ref),
         updated_at = EXCLUDED.updated_at`,
      [
        rec.objectId,
        rec.ownerType,
        rec.ownerId,
        rec.storageLocation,
        rec.bucket,
        rec.sizeBytes,
        rec.sha256,
        rec.contentType,
        rec.version,
        rec.tier,
        rec.accessCountWindow,
        rec.lastAccessAt,
        rec.migrationStatus,
        rec.telegramArchiveRef,
        rec.createdAt,
        rec.updatedAt,
      ]
    );
  }

  public async getStorageObject(objectId: string): Promise<StorageObjectRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM storage_objects WHERE object_id = $1 LIMIT 1",
      [objectId]
    );
    return res.rows.length > 0 ? mapStorageRow(res.rows[0]) : null;
  }

  public async recordObjectAccess(
    objectId: string,
    delta: number,
    lastAccessAt: number
  ): Promise<void> {
    await this.pool.query(
      `UPDATE storage_objects
       SET access_count_window = access_count_window + $2,
           last_access_at = GREATEST(COALESCE(last_access_at, 0), $3),
           updated_at = $3
       WHERE object_id = $1`,
      [objectId, Math.max(1, Math.floor(delta)), lastAccessAt]
    );
  }

  public async updateObjectTier(
    objectId: string,
    tier: DataTier,
    migrationStatus: string,
    updatedAt: number
  ): Promise<void> {
    await this.pool.query(
      `UPDATE storage_objects
       SET tier = $2, migration_status = $3, updated_at = $4
       WHERE object_id = $1`,
      [objectId, tier, migrationStatus, updatedAt]
    );
  }

  public async setTelegramArchiveRef(
    objectId: string,
    ref: string,
    updatedAt: number
  ): Promise<void> {
    await this.pool.query(
      `UPDATE storage_objects
       SET telegram_archive_ref = $2, updated_at = $3
       WHERE object_id = $1`,
      [objectId, ref, updatedAt]
    );
  }

  public async upsertMigration(rec: DdlmMigrationRecord): Promise<DdlmMigrationRecord> {
    const res = await this.pool.query(
      `INSERT INTO ddlm_migrations (
         migration_id, entity_type, entity_id, source_tier, target_tier, version,
         checksum_sha256, row_count, size_bytes, state, attempts, last_error,
         created_at, updated_at, completed_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (entity_type, entity_id, version, target_tier) DO UPDATE SET
         updated_at = ddlm_migrations.updated_at
       RETURNING *`,
      [
        rec.migrationId,
        rec.entityType,
        rec.entityId,
        rec.sourceTier,
        rec.targetTier,
        rec.version,
        rec.checksumSha256,
        rec.rowCount,
        rec.sizeBytes,
        rec.state,
        rec.attempts,
        rec.lastError,
        rec.createdAt,
        rec.updatedAt,
        rec.completedAt,
      ]
    );
    return mapMigrationRow(res.rows[0]);
  }

  public async getMigrationByKey(
    entityType: string,
    entityId: string,
    version: number,
    targetTier: "primary" | "parent"
  ): Promise<DdlmMigrationRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM ddlm_migrations
       WHERE entity_type = $1 AND entity_id = $2 AND version = $3 AND target_tier = $4
       LIMIT 1`,
      [entityType, entityId, version, targetTier]
    );
    return res.rows.length > 0 ? mapMigrationRow(res.rows[0]) : null;
  }

  public async updateMigrationState(params: {
    migrationId: string;
    state: MigrationState;
    checksumSha256?: string | null;
    rowCount?: number | null;
    sizeBytes?: number | null;
    attempts?: number;
    lastError?: string | null;
    updatedAt: number;
    completedAt?: number | null;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE ddlm_migrations
       SET state = $2,
           checksum_sha256 = COALESCE($3, checksum_sha256),
           row_count = COALESCE($4, row_count),
           size_bytes = COALESCE($5, size_bytes),
           attempts = COALESCE($6, attempts),
           last_error = $7,
           updated_at = $8,
           completed_at = COALESCE($9, completed_at)
       WHERE migration_id = $1`,
      [
        params.migrationId,
        params.state,
        params.checksumSha256 ?? null,
        params.rowCount ?? null,
        params.sizeBytes ?? null,
        params.attempts ?? null,
        params.lastError ?? null,
        params.updatedAt,
        params.completedAt ?? null,
      ]
    );
  }
}
