import crypto from "crypto";
import { verifyTransferIntegrity } from "./integrity-checker";
import type { MigrationState, StorageRegistryStore } from "./storage-registry";

export interface MigrationCopyArtifact {
  sha256: string;
  version: number;
  rowCount?: number;
  sizeBytes: number;
}

export interface MigrationJobInput {
  entityType: string;
  entityId: string;
  sourceTier: "primary" | "parent";
  targetTier: "primary" | "parent";
  version: number;
  expectedSha256: string;
  expectedRowCount?: number;
  expectedSizeBytes: number;
  objectId?: string;
  pruneAfterCutover?: boolean;
  pruneGracePeriodSec?: number;
  // Optional version fence for mutable records
  readCurrentVersion?: () => Promise<number>;
  copyToDestination: () => Promise<MigrationCopyArtifact>;
  verifyDestination: () => Promise<MigrationCopyArtifact>;
  cutoverRegistry?: (checksumSha256: string) => Promise<void>;
  pruneSource?: () => Promise<void>;
}

export interface MigrationJobResult {
  migrationId: string;
  state: MigrationState;
  copied: boolean;
  verified: boolean;
  pruned: boolean;
  issues: string[];
  error?: string;
}

export class DataMigrator {
  private readonly registry: StorageRegistryStore;
  private readonly nowSec: () => number;

  constructor(registry: StorageRegistryStore, options: { nowSec?: () => number } = {}) {
    this.registry = registry;
    this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  public async execute(input: MigrationJobInput): Promise<MigrationJobResult> {
    if (input.sourceTier === input.targetTier) {
      throw new Error("sourceTier and targetTier must differ.");
    }
    const now = this.nowSec();
    const record = await this.registry.upsertMigration({
      migrationId: `ddlm_${crypto.randomBytes(10).toString("hex")}`,
      entityType: input.entityType,
      entityId: input.entityId,
      sourceTier: input.sourceTier,
      targetTier: input.targetTier,
      version: input.version,
      checksumSha256: null,
      rowCount: null,
      sizeBytes: input.expectedSizeBytes,
      state: "PENDING",
      attempts: 0,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    });

    if (record.state === "PRUNED") {
      return {
        migrationId: record.migrationId,
        state: "PRUNED",
        copied: true,
        verified: true,
        pruned: true,
        issues: [],
      };
    }

    // If already verified & cut over, only evaluate safe prune gate
    if (record.state === "COMPLETED" || record.state === "PRUNING") {
      const pruned = await this.maybePruneSource(
        record.migrationId,
        record.completedAt ?? now,
        input
      );
      return {
        migrationId: record.migrationId,
        state: pruned ? "PRUNED" : "COMPLETED",
        copied: true,
        verified: true,
        pruned,
        issues: [],
      };
    }

    const attempts = record.attempts + 1;
    let copied = false;
    let verified = false;

    try {
      // Mutable-record version fence prior to copying
      if (input.readCurrentVersion) {
        const liveVersion = await input.readCurrentVersion();
        if (liveVersion !== input.version) {
          const msg = `version_fence_conflict: expected=${input.version}, live=${liveVersion}`;
          await this.registry.updateMigrationState({
            migrationId: record.migrationId,
            state: "FAILED",
            attempts,
            lastError: msg,
            updatedAt: this.nowSec(),
          });
          return {
            migrationId: record.migrationId,
            state: "FAILED",
            copied: false,
            verified: false,
            pruned: false,
            issues: [msg],
            error: msg,
          };
        }
      }

      if (input.objectId) {
        await this.registry.updateObjectTier(
          input.objectId,
          input.targetTier === "parent" ? "demoting" : "promoting",
          "copying",
          this.nowSec()
        );
      }

      await this.registry.updateMigrationState({
        migrationId: record.migrationId,
        state: "COPYING",
        attempts,
        lastError: null,
        updatedAt: this.nowSec(),
      });
      await input.copyToDestination();
      copied = true;

      await this.registry.updateMigrationState({
        migrationId: record.migrationId,
        state: "VERIFYING",
        attempts,
        lastError: null,
        updatedAt: this.nowSec(),
      });
      const destArtifact = await input.verifyDestination();
      const check = verifyTransferIntegrity(
        {
          sha256: input.expectedSha256,
          version: input.version,
          rowCount: input.expectedRowCount,
          sizeBytes: input.expectedSizeBytes,
        },
        destArtifact
      );

      if (!check.ok) {
        const msg = `integrity_verification_failed: ${check.issues.join("; ")}`;
        await this.registry.updateMigrationState({
          migrationId: record.migrationId,
          state: "FAILED",
          checksumSha256: destArtifact.sha256,
          rowCount: destArtifact.rowCount ?? null,
          sizeBytes: destArtifact.sizeBytes,
          attempts,
          lastError: msg.slice(0, 500),
          updatedAt: this.nowSec(),
        });
        if (input.objectId) {
          await this.registry.updateObjectTier(
            input.objectId,
            input.sourceTier,
            "failed_verify",
            this.nowSec()
          );
        }
        return {
          migrationId: record.migrationId,
          state: "FAILED",
          copied: true,
          verified: false,
          pruned: false,
          issues: check.issues,
          error: msg,
        };
      }
      verified = true;

      // Re-check mutable version fence right before cutover
      if (input.readCurrentVersion) {
        const postCopyVersion = await input.readCurrentVersion();
        if (postCopyVersion !== input.version) {
          const msg = `version_fence_conflict_before_cutover: expected=${input.version}, live=${postCopyVersion}`;
          await this.registry.updateMigrationState({
            migrationId: record.migrationId,
            state: "FAILED",
            attempts,
            lastError: msg,
            updatedAt: this.nowSec(),
          });
          if (input.objectId) {
            await this.registry.updateObjectTier(
              input.objectId,
              input.sourceTier,
              "failed_fence",
              this.nowSec()
            );
          }
          return {
            migrationId: record.migrationId,
            state: "FAILED",
            copied: true,
            verified: true,
            pruned: false,
            issues: [msg],
            error: msg,
          };
        }
      }

      await this.registry.updateMigrationState({
        migrationId: record.migrationId,
        state: "CUTTING_OVER",
        checksumSha256: destArtifact.sha256,
        rowCount: destArtifact.rowCount ?? null,
        sizeBytes: destArtifact.sizeBytes,
        attempts,
        lastError: null,
        updatedAt: this.nowSec(),
      });

      if (input.cutoverRegistry) {
        await input.cutoverRegistry(destArtifact.sha256);
      }
      if (input.objectId) {
        await this.registry.updateObjectTier(
          input.objectId,
          input.targetTier,
          "idle",
          this.nowSec()
        );
      }

      const completedAt = this.nowSec();
      await this.registry.updateMigrationState({
        migrationId: record.migrationId,
        state: "COMPLETED",
        checksumSha256: destArtifact.sha256,
        rowCount: destArtifact.rowCount ?? null,
        sizeBytes: destArtifact.sizeBytes,
        attempts,
        lastError: null,
        updatedAt: completedAt,
        completedAt,
      });

      const pruned = await this.maybePruneSource(record.migrationId, completedAt, input);
      return {
        migrationId: record.migrationId,
        state: pruned ? "PRUNED" : "COMPLETED",
        copied,
        verified,
        pruned,
        issues: [],
      };
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      await this.registry.updateMigrationState({
        migrationId: record.migrationId,
        state: "FAILED",
        attempts,
        lastError: msg,
        updatedAt: this.nowSec(),
      });
      return {
        migrationId: record.migrationId,
        state: "FAILED",
        copied,
        verified,
        pruned: false,
        issues: [msg],
        error: msg,
      };
    }
  }

  private async maybePruneSource(
    migrationId: string,
    completedAt: number,
    input: MigrationJobInput
  ): Promise<boolean> {
    if (!input.pruneAfterCutover || !input.pruneSource) return false;
    const graceSec = Math.max(0, input.pruneGracePeriodSec ?? 0);
    if (this.nowSec() - completedAt < graceSec) {
      return false;
    }
    await this.registry.updateMigrationState({
      migrationId,
      state: "PRUNING",
      lastError: null,
      updatedAt: this.nowSec(),
    });
    await input.pruneSource();
    await this.registry.updateMigrationState({
      migrationId,
      state: "PRUNED",
      lastError: null,
      updatedAt: this.nowSec(),
    });
    return true;
  }
}
