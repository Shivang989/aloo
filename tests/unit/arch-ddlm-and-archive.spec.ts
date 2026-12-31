import { describe, it, expect, vi } from "vitest";
import { Readable } from "stream";
import {
  analyzePayloadSize,
  estimateDatasetSize,
  UsageTracker,
  TieringEngine,
  computeSha256Hex,
  computeCanonicalRecordSha256,
  verifyTransferIntegrity,
  DataMigrator,
  RetrievalEngine,
  StorageRegistryStore,
  StorageObjectRecord,
  DdlmMigrationRecord,
  MigrationState,
} from "../../src/ddlm";
import {
  TelegramArchiveService,
  ArchiveManifestStore,
  ArchiveManifestRecord,
  createTelegramBotApiUploader,
  reassembleAndVerifyChunks,
  verifyManifestCompleteness,
} from "../../src/archive/telegram-archive";
import type { SeaweedFsParentClient } from "../../src/db/clients/seaweedfs-client";
import type { CassandraParentClient } from "../../src/db/clients/cassandra-client";

function createInMemoryRegistry(): StorageRegistryStore & {
  objects: Map<string, StorageObjectRecord>;
  migrations: Map<string, DdlmMigrationRecord>;
} {
  const objects = new Map<string, StorageObjectRecord>();
  const migrations = new Map<string, DdlmMigrationRecord>();
  const keyOf = (t: string, id: string, v: number, target: string) =>
    `${t}:${id}:v${v}:${target}`;

  return {
    objects,
    migrations,
    async upsertStorageObject(rec) {
      objects.set(rec.objectId, { ...rec });
    },
    async getStorageObject(objectId) {
      const r = objects.get(objectId);
      return r ? { ...r } : null;
    },
    async recordObjectAccess(objectId, delta, lastAccessAt) {
      const r = objects.get(objectId);
      if (r) {
        r.accessCountWindow += delta;
        r.lastAccessAt = lastAccessAt;
      }
    },
    async updateObjectTier(objectId, tier, status, updatedAt) {
      const r = objects.get(objectId);
      if (r) {
        r.tier = tier;
        r.migrationStatus = status;
        r.updatedAt = updatedAt;
      }
    },
    async setTelegramArchiveRef(objectId, ref, updatedAt) {
      const r = objects.get(objectId);
      if (r) {
        r.telegramArchiveRef = ref;
        r.updatedAt = updatedAt;
      }
    },
    async upsertMigration(rec) {
      const k = keyOf(rec.entityType, rec.entityId, rec.version, rec.targetTier);
      const existing = migrations.get(k);
      if (existing) return { ...existing };
      migrations.set(k, { ...rec });
      return { ...rec };
    },
    async getMigrationByKey(t, id, v, target) {
      const m = migrations.get(keyOf(t, id, v, target));
      return m ? { ...m } : null;
    },
    async updateMigrationState(params) {
      for (const m of migrations.values()) {
        if (m.migrationId === params.migrationId) {
          m.state = params.state as MigrationState;
          if (params.checksumSha256 !== undefined) m.checksumSha256 = params.checksumSha256;
          if (params.rowCount !== undefined) m.rowCount = params.rowCount;
          if (params.sizeBytes !== undefined) m.sizeBytes = params.sizeBytes;
          if (params.attempts !== undefined) m.attempts = params.attempts;
          m.lastError = params.lastError ?? null;
          m.updatedAt = params.updatedAt;
          if (params.completedAt !== undefined) m.completedAt = params.completedAt;
        }
      }
    },
  };
}

describe("Architecture Steps 8–9: DDLM & Independent Telegram Archive", () => {
  it("analyzes sizes, tracks usage in bounded batches, and re-queues failed flushes", async () => {
    expect(analyzePayloadSize("abc").classification).toBe("small");
    expect(estimateDatasetSize(1000, 512).classification).toBe("large");

    const tracker = new UsageTracker({ maxKeys: 2, nowSec: () => 100 });
    tracker.recordAccess("object", "a", 2);
    tracker.recordAccess("object", "b", 1);
    tracker.recordAccess("object", "c", 1); // evicts "a"
    expect(tracker.peek("object", "a")).toBeNull();
    expect(tracker.getStats().droppedKeys).toBe(1);

    await expect(
      tracker.flush(async () => {
        throw new Error("db_busy");
      })
    ).rejects.toThrow("db_busy");
    expect(tracker.getStats().pendingKeys).toBe(2);

    const flushed: string[] = [];
    const count = await tracker.flush(async (batch) => {
      flushed.push(...batch.map((b) => b.entityKey));
    });
    expect(count).toBe(2);
    expect(flushed.sort()).toEqual(["object:b", "object:c"]);
  });

  it("evaluates tiering rules with hysteresis and keeps large binary objects on Parent", () => {
    const engine = new TieringEngine();
    const now = 200 * 86_400;

    // Small + hot -> keep primary
    expect(
      engine.evaluate({
        category: "active",
        currentTier: "primary",
        sizeBytes: 1024,
        accessCountWindow: 5,
        lastAccessAt: now - 10,
        lastTransitionAt: null,
        isBinaryObject: false,
        nowSec: now,
      }).action
    ).toBe("keep_primary");

    // Small + inactive 100d (< 180d threshold) -> keep primary
    expect(
      engine.evaluate({
        category: "active",
        currentTier: "primary",
        sizeBytes: 1024,
        accessCountWindow: 0,
        lastAccessAt: now - 100 * 86_400,
        lastTransitionAt: null,
        isBinaryObject: false,
        nowSec: now,
      }).action
    ).toBe("keep_primary");

    // Large + inactive 35d (>= 30d threshold) -> early demotion
    expect(
      engine.evaluate({
        category: "active",
        currentTier: "primary",
        sizeBytes: 512 * 1024,
        accessCountWindow: 0,
        lastAccessAt: now - 35 * 86_400,
        lastTransitionAt: null,
        isBinaryObject: false,
        nowSec: now,
      }).action
    ).toBe("demote_to_parent");

    // Cooldown prevents flip-flop oscillation
    expect(
      engine.evaluate({
        category: "document",
        currentTier: "parent",
        sizeBytes: 2048,
        accessCountWindow: 20,
        lastAccessAt: now - 5,
        lastTransitionAt: now - 60,
        isBinaryObject: false,
        nowSec: now,
      }).action
    ).toBe("defer_cooldown");

    // Parent repeated access promotes structured record, but NOT large binary object
    expect(
      engine.evaluate({
        category: "document",
        currentTier: "parent",
        sizeBytes: 2048,
        accessCountWindow: 10,
        lastAccessAt: now - 5,
        lastTransitionAt: now - 30 * 86_400,
        isBinaryObject: false,
        nowSec: now,
      }).action
    ).toBe("promote_to_primary");

    expect(
      engine.evaluate({
        category: "object",
        currentTier: "parent",
        sizeBytes: 2 * 1024 * 1024,
        accessCountWindow: 100,
        lastAccessAt: now - 5,
        lastTransitionAt: now - 30 * 86_400,
        isBinaryObject: true,
        nowSec: now,
      }).action
    ).toBe("serve_direct_parent");
  });

  it("enforces integrity verification, version fence, retry idempotency, and prune grace gate", async () => {
    const h1 = computeCanonicalRecordSha256({ b: 2, a: 1 });
    const h2 = computeCanonicalRecordSha256({ a: 1, b: 2 });
    expect(h1).toBe(h2);
    expect(
      verifyTransferIntegrity(
        { sha256: h1, version: 2, rowCount: 10 },
        { sha256: h2, version: 2, rowCount: 10 }
      ).ok
    ).toBe(true);

    let clock = 1_000;
    const registry = createInMemoryRegistry();
    await registry.upsertStorageObject({
      objectId: "obj_1",
      ownerType: "user",
      ownerId: "10",
      storageLocation: "objects/user/10/obj_1/v1",
      bucket: "aloo-objects",
      sizeBytes: 12,
      sha256: h1,
      contentType: "application/json",
      version: 1,
      tier: "primary",
      accessCountWindow: 0,
      lastAccessAt: 100,
      migrationStatus: "idle",
      telegramArchiveRef: null,
      createdAt: 100,
      updatedAt: 100,
    });

    const migrator = new DataMigrator(registry, { nowSec: () => clock });
    const pruneSpy = vi.fn(async () => undefined);

    // 1. Checksum mismatch blocks cutover and prune
    const bad = await migrator.execute({
      entityType: "object",
      entityId: "obj_1",
      sourceTier: "primary",
      targetTier: "parent",
      version: 1,
      expectedSha256: h1,
      expectedSizeBytes: 12,
      objectId: "obj_1",
      pruneAfterCutover: true,
      copyToDestination: async () => ({ sha256: h1, version: 1, sizeBytes: 12 }),
      verifyDestination: async () => ({
        sha256: computeSha256Hex("corrupt"),
        version: 1,
        sizeBytes: 12,
      }),
      pruneSource: pruneSpy,
    });
    expect(bad.state).toBe("FAILED");
    expect(pruneSpy).not.toHaveBeenCalled();

    // 2. Retry succeeds and retains source during prune grace period
    const cutover = await migrator.execute({
      entityType: "object",
      entityId: "obj_1",
      sourceTier: "primary",
      targetTier: "parent",
      version: 1,
      expectedSha256: h1,
      expectedSizeBytes: 12,
      objectId: "obj_1",
      pruneAfterCutover: true,
      pruneGracePeriodSec: 3600,
      readCurrentVersion: async () => 1,
      copyToDestination: async () => ({ sha256: h1, version: 1, sizeBytes: 12 }),
      verifyDestination: async () => ({ sha256: h1, version: 1, sizeBytes: 12 }),
      pruneSource: pruneSpy,
    });
    expect(cutover.state).toBe("COMPLETED");
    expect(cutover.pruned).toBe(false);
    expect((await registry.getStorageObject("obj_1"))?.tier).toBe("parent");
    expect(pruneSpy).not.toHaveBeenCalled();

    // 3. After grace period expires, re-running prunes safely once without re-copying
    clock += 3601;
    const copyAgain = vi.fn(async () => ({ sha256: h1, version: 1, sizeBytes: 12 }));
    const prunedRes = await migrator.execute({
      entityType: "object",
      entityId: "obj_1",
      sourceTier: "primary",
      targetTier: "parent",
      version: 1,
      expectedSha256: h1,
      expectedSizeBytes: 12,
      pruneAfterCutover: true,
      pruneGracePeriodSec: 3600,
      copyToDestination: copyAgain,
      verifyDestination: async () => ({ sha256: h1, version: 1, sizeBytes: 12 }),
      pruneSource: pruneSpy,
    });
    expect(prunedRes.state).toBe("PRUNED");
    expect(copyAgain).not.toHaveBeenCalled();
    expect(pruneSpy).toHaveBeenCalledTimes(1);

    // 4. Version fence conflict stops mutable migration
    const fenced = await migrator.execute({
      entityType: "doc",
      entityId: "d1",
      sourceTier: "primary",
      targetTier: "parent",
      version: 2,
      expectedSha256: h1,
      expectedSizeBytes: 12,
      readCurrentVersion: async () => 3,
      copyToDestination: async () => ({ sha256: h1, version: 2, sizeBytes: 12 }),
      verifyDestination: async () => ({ sha256: h1, version: 2, sizeBytes: 12 }),
    });
    expect(fenced.state).toBe("FAILED");
    expect(fenced.error).toContain("version_fence_conflict");
  });

  it("streams direct Parent objects and verifies chunked promotion reads", async () => {
    const usage = new UsageTracker();
    const seaweed = {
      getObjectStream: vi.fn(async () => ({
        stream: Readable.from([Buffer.from("bin")]),
        contentLength: 3,
      })),
    } as unknown as SeaweedFsParentClient;
    const cass = {
      queryEconomyTxHistory: vi.fn(async () => []),
      queryBroadcastLogsByCampaign: vi.fn(async () => []),
    } as unknown as CassandraParentClient;

    const retriever = new RetrievalEngine({ seaweed, cassandra: cass, usageTracker: usage });
    const obj = await retriever.fetchObjectDirect("o1", "objects/u/1/o1/v1");
    expect(obj.contentLength).toBe(3);
    expect(usage.peek("object", "o1")?.totalAccesses).toBe(1);

    const promo = await retriever.fetchChunksForPromotion({
      chunkIds: ["c1", "c2"],
      loadChunk: async (cid) => [{ cid }],
      expectedSha256: computeSha256Hex(JSON.stringify([{ cid: "c1" }, { cid: "c2" }])),
    });
    expect(promo.verified).toBe(true);
    expect(promo.rows).toBe(2);
  });

  it("keeps Telegram archive optional, chunked, encrypted, verified, and non-blocking", async () => {
    const disabled = new TelegramArchiveService({
      config: {
        enabled: false,
        chatId: "",
        maxChunkBytes: 4,
        requireEncrypted: true,
        maxUploadRetries: 2,
      },
    });
    expect(
      await disabled.archivePayload({
        archiveType: "pg_dump",
        sourceName: "aloo_core.dump.gpg",
        version: "v1",
        data: Buffer.from("secret"),
        encrypted: true,
      })
    ).toEqual({ status: "disabled", reason: "disabled_by_env" });

    const manifestRecords: ArchiveManifestRecord[] = [];
    const uploadedBuffers: Buffer[] = [];
    const store: ArchiveManifestStore = {
      async recordChunk(rec) {
        manifestRecords.push(rec);
      },
      async getArchiveChunks(archiveId) {
        return manifestRecords.filter((m) => m.archiveId === archiveId);
      },
    };
    const svc = new TelegramArchiveService({
      config: {
        enabled: true,
        chatId: "-100999888777",
        maxChunkBytes: 4,
        requireEncrypted: true,
        maxUploadRetries: 2,
      },
      manifestStore: store,
      uploader: {
        async uploadDocument(req) {
          uploadedBuffers.push(req.data);
          return {
            messageId: 100 + uploadedBuffers.length,
            fileId: `file_${uploadedBuffers.length}`,
          };
        },
      },
    });

    // Reject unencrypted upload
    await expect(
      svc.archivePayload({
        archiveType: "pg_dump",
        sourceName: "raw.dump",
        version: "v1",
        data: Buffer.from("plaintext"),
        encrypted: false,
      })
    ).rejects.toThrow(/unencrypted/);

    // Multi-chunk encrypted upload + manifest verification + reassembly + tamper check
    const raw = Buffer.from("0123456789");
    const archived = await svc.archivePayload({
      archiveType: "pg_dump",
      sourceName: "aloo_core.dump.gpg",
      version: "2026-12-31",
      data: raw,
      encrypted: true,
    });
    expect(archived.status).toBe("archived");
    expect(archived.chunksUploaded).toBe(3);
    expect(verifyManifestCompleteness(manifestRecords).ok).toBe(true);
    expect(verifyManifestCompleteness(manifestRecords.slice(0, 2)).ok).toBe(false);

    const reassembled = reassembleAndVerifyChunks(
      manifestRecords.map((m, idx) => ({
        chunkIndex: m.chunkIndex,
        data: uploadedBuffers[idx],
        expectedChunkSha256: m.chunkSha256,
      })),
      archived.fullSha256!
    );
    expect(reassembled.ok).toBe(true);
    expect(reassembled.data?.equals(raw)).toBe(true);

    const tampered = reassembleAndVerifyChunks(
      manifestRecords.map((m, idx) => ({
        chunkIndex: m.chunkIndex,
        data: idx === 1 ? Buffer.from("XXXX") : uploadedBuffers[idx],
        expectedChunkSha256: m.chunkSha256,
      })),
      archived.fullSha256!
    );
    expect(tampered.ok).toBe(false);

    // Non-blocking wrapper absorbs Telegram outages
    const failingSvc = new TelegramArchiveService({
      config: {
        enabled: true,
        chatId: "-100999888777",
        maxChunkBytes: 1024,
        requireEncrypted: true,
        maxUploadRetries: 1,
      },
      manifestStore: store,
      uploader: {
        async uploadDocument() {
          throw new Error("telegram_unreachable");
        },
      },
    });
    const safeFail = await failingSvc.tryArchiveBackup({
      archiveType: "pg_dump",
      sourceName: "aloo_core.dump.gpg",
      version: "v2",
      data: raw,
      encrypted: true,
    });
    expect(safeFail.status).toBe("failed");

    // Bot API uploader respects 429 retry_after (bounded)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), {
          status: 429,
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { message_id: 777, document: { file_id: "f777" } } }),
          { status: 200 }
        )
      );
    const sleepMock = vi.fn(async () => undefined);
    const botUploader = createTelegramBotApiUploader({
      botToken: "test_token",
      fetchImpl: fetchMock,
      sleepFn: sleepMock,
    });
    const upRes = await botUploader.uploadDocument({
      chatId: "-100999888777",
      filename: "a.gpg",
      caption: "test",
      data: Buffer.from("abc"),
    });
    expect(upRes).toEqual({ messageId: 777, fileId: "f777" });
    expect(sleepMock).toHaveBeenCalledWith(1000);
  });
});
