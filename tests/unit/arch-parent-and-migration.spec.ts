import { describe, it, expect, vi } from "vitest";
import { Readable } from "stream";
import {
  CassandraParentClient,
  CassandraParentUnavailableError,
  toYyyymm,
  toDayBucket,
  toSafeNumber,
} from "../../src/db/clients/cassandra-client";
import {
  SeaweedFsParentClient,
  buildObjectStoragePath,
} from "../../src/db/clients/seaweedfs-client";
import { ParentRouter, selectServingPath } from "../../src/db/router/parent-router";
import { ShardRouter } from "../../src/db/router/hash-ring";
import { userKey } from "../../src/db/router/entity-keys";
import {
  analyzeRoutingSkew,
  compareReconciliationTotals,
  resolveIdempotencyOwner,
  buildSequenceResetSql,
} from "../../src/db/migration/reconcile";

async function readStreamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("Architecture Step 6: Parent Layer (Cassandra + SeaweedFS) & Migration Tooling", () => {
  it("writes/reads Cassandra history, normalizes Long values, and opens circuit on failure", async () => {
    const exec = vi.fn(async (sql: string) => {
      if (sql.startsWith("SELECT key FROM system.local")) return { rows: [{ key: "local" }] };
      if (sql.includes("FROM economy_tx_by_user_month")) {
        return {
          rows: [
            {
              user_id: { toNumber: () => 42 },
              created_at: "1700000000",
              origin_shard_id: 3,
              tx_id: 99n,
              tx_type: "transfer_out",
              amount: -250,
              balance_before: 1000,
              balance_after: 750,
              reference_id: "tx_abc",
              payload_sha256: null,
              archived_at: 1700000100,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const cass = new CassandraParentClient(
      { contactPoints: ["127.0.0.1"], localDc: "dc1", keyspace: "aloo_parent" },
      () => ({ connect: vi.fn(async () => undefined), execute: exec, shutdown: vi.fn(async () => undefined) })
    );
    await cass.init();
    expect(toYyyymm(1700000000)).toBe(202311);
    expect(toDayBucket(1700000000)).toBe("2023-11-14");
    expect(toSafeNumber({ toNumber: () => 7 })).toBe(7);

    await cass.insertEconomyTxHistory({
      userId: 42,
      createdAt: 1700000000,
      originShardId: 3,
      txId: 99,
      txType: "transfer_out",
      amount: -250,
      balanceBefore: 1000,
      balanceAfter: 750,
    });
    const rows = await cass.queryEconomyTxHistory(42, 202311, 10);
    expect(rows[0].userId).toBe(42);
    expect(rows[0].txId).toBe(99);
    expect(rows[0].originShardId).toBe(3);

    exec.mockRejectedValue(new Error("cass down"));
    for (let i = 0; i < 3; i++) {
      await expect(cass.queryEconomyTxHistory(42, 202311)).rejects.toThrow("cass down");
    }
    await expect(cass.queryEconomyTxHistory(42, 202311)).rejects.toBeInstanceOf(
      CassandraParentUnavailableError
    );
    await cass.close();
  });

  it("handles SeaweedFS object upload/stream/404, path guards, and Filer HTTP adapter", async () => {
    expect(
      buildObjectStoragePath({ ownerType: "user", ownerId: "123", objectId: "avatar", version: 2 })
    ).toBe("objects/user/123/avatar/v2");
    expect(() =>
      buildObjectStoragePath({ ownerType: "user", ownerId: "../bad", objectId: "x", version: 1 })
    ).toThrow(/Invalid SeaweedFS path segment/);

    const send = vi.fn(async (cmd: any) => {
      const name = cmd.constructor?.name;
      if (name === "PutObjectCommand") return { ETag: '"etag1"' };
      if (name === "HeadObjectCommand") {
        if (cmd.input.Key.includes("missing")) {
          const err = new Error("NotFound") as Error & { name: string; $metadata: { httpStatusCode: number } };
          err.name = "NotFound";
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return { ContentLength: 11, ContentType: "text/plain", Metadata: { sha256: "abc" } };
      }
      if (name === "GetObjectCommand") {
        return {
          Body: Readable.from([Buffer.from("hello world")]),
          ContentLength: 11,
          ContentType: "text/plain",
        };
      }
      return {};
    });

    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ Entries: [{ FullPath: "/exports/a.gpg", FileSize: 100 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    const sw = new SeaweedFsParentClient(
      {
        s3Endpoint: "http://127.0.0.1:8333",
        filerUrl: "http://127.0.0.1:8888",
        bucket: "aloo-objects",
        accessKeyId: "k",
        secretAccessKey: "s",
      },
      { s3Client: { send }, fetchImpl }
    );

    const receipt = await sw.putObject({
      ownerType: "user",
      ownerId: "123",
      objectId: "note",
      version: 1,
      body: Buffer.from("hello world"),
      contentType: "text/plain",
    });
    expect(receipt.sizeBytes).toBe(11);
    expect(receipt.sha256).toHaveLength(64);
    expect((await sw.headObject("objects/user/123/missing/v1")).exists).toBe(false);
    expect((await sw.headObject(receipt.storageLocation)).exists).toBe(true);
    // 404 must not degrade the circuit
    expect(sw.getHealthSnapshot().state).toBe("connected");

    const obj = await sw.getObjectStream(receipt.storageLocation);
    expect(await readStreamToString(obj.stream)).toBe("hello world");
    expect(await sw.filerPing()).toBe(true);
    expect((await sw.filerList("/exports"))[0].FullPath).toBe("/exports/a.gpg");
  });

  it("selects serving paths A/B/C and keeps binary blobs on SeaweedFS direct serving", async () => {
    expect(
      selectServingPath({
        category: "active",
        currentTier: "primary",
        sizeBytes: 512,
        recentAccessCount: 10,
        ageSeconds: 60,
        isBinaryObject: false,
      }).path
    ).toBe("primary_direct");

    expect(
      selectServingPath({
        category: "historical",
        currentTier: "parent",
        sizeBytes: 1024,
        recentAccessCount: 1,
        ageSeconds: 200 * 86400,
        isBinaryObject: false,
      })
    ).toMatchObject({ path: "parent_direct", target: "cassandra" });

    expect(
      selectServingPath({
        category: "document",
        currentTier: "parent",
        sizeBytes: 4096,
        recentAccessCount: 8,
        ageSeconds: 100 * 86400,
        isBinaryObject: false,
      })
    ).toMatchObject({ path: "parent_to_primary_promote", target: "primary" });

    // Large binary blob must remain direct from SeaweedFS even when repeatedly accessed
    expect(
      selectServingPath({
        category: "object",
        currentTier: "parent",
        sizeBytes: 10 * 1024 * 1024,
        recentAccessCount: 50,
        ageSeconds: 10,
        isBinaryObject: true,
      })
    ).toMatchObject({ path: "parent_direct", target: "seaweedfs" });

    const cassMock = {
      queryEconomyTxHistory: vi.fn(async () => [
        {
          userId: 1,
          createdAt: 1,
          originShardId: 0,
          txId: 1,
          txType: "daily",
          amount: 100,
          balanceBefore: 0,
          balanceAfter: 100,
        },
      ]),
    } as unknown as CassandraParentClient;
    const pr = new ParentRouter({ cassandra: cassMock });
    const hist = await pr.serveEconomyHistory({
      userId: 1,
      yyyymm: 202311,
      ageSeconds: 120 * 86400,
      readPrimary: async () => [],
    });
    expect(hist.decision.path).toBe("parent_direct");
    expect(hist.rows).toHaveLength(1);
  });

  it("analyzes routing skew, resolves idempotency owners, and reconciles totals", () => {
    const router = new ShardRouter({ shardCount: 8, totalSlots: 1024, routingVersion: "v1" });
    const skew = analyzeRoutingSkew(
      router,
      Array.from({ length: 800 }, (_, i) => userKey(i + 1)),
      "user"
    );
    expect(skew.totalKeys).toBe(800);
    expect(skew.counts.reduce((a, b) => a + b, 0)).toBe(800);

    const refMap = new Map<string, number>([["gift_upd_77", 555]]);
    expect(resolveIdempotencyOwner("gift_upd_77", refMap)).toBe(555);
    expect(resolveIdempotencyOwner("unknown", refMap)).toBeNull();

    const base = {
      rowCounts: { users: 10, economy_transactions: 25 },
      sumUserBalance: 5000,
      sumBankBalance: 1000,
      sumInventoryQty: 12,
      sumEconomyTxDelta: 4000,
      negativeBalanceUsers: 0,
    };
    expect(compareReconciliationTotals(base, { ...base })).toEqual({ ok: true, mismatches: [] });
    const bad = compareReconciliationTotals(base, {
      ...base,
      rowCounts: { users: 9, economy_transactions: 25 },
      sumUserBalance: 4999,
      negativeBalanceUsers: 1,
    });
    expect(bad.ok).toBe(false);
    expect(bad.mismatches).toHaveLength(3);
    expect(buildSequenceResetSql("economy_transactions")).toContain("setval");
  });
});
