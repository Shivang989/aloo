import type {
  CassandraParentClient,
  EconomyTxHistoryRecord,
  BroadcastLogHistoryRecord,
} from "../db/clients/cassandra-client";
import type {
  SeaweedFsParentClient,
  ObjectStreamResult,
} from "../db/clients/seaweedfs-client";
import { computeSha256Hex, constantTimeHexEquals } from "./integrity-checker";
import type { UsageTracker } from "./usage-tracker";

export class RetrievalEngine {
  private readonly cassandra: CassandraParentClient | null;
  private readonly seaweed: SeaweedFsParentClient | null;
  private readonly usageTracker: UsageTracker | null;

  constructor(params: {
    cassandra?: CassandraParentClient | null;
    seaweed?: SeaweedFsParentClient | null;
    usageTracker?: UsageTracker | null;
  }) {
    this.cassandra = params.cassandra ?? null;
    this.seaweed = params.seaweed ?? null;
    this.usageTracker = params.usageTracker ?? null;
  }

  public async fetchObjectDirect(
    objectId: string,
    storageLocation: string
  ): Promise<ObjectStreamResult> {
    if (!this.seaweed) {
      throw new Error("SeaweedFS client is not configured in RetrievalEngine.");
    }
    this.usageTracker?.recordAccess("object", objectId, 1);
    return this.seaweed.getObjectStream(storageLocation);
  }

  public async fetchEconomyHistoryPage(params: {
    userId: number;
    yyyymm: number;
    limit?: number;
  }): Promise<EconomyTxHistoryRecord[]> {
    if (!this.cassandra) {
      throw new Error("Cassandra client is not configured in RetrievalEngine.");
    }
    this.usageTracker?.recordAccess("economy_history", `${params.userId}:${params.yyyymm}`, 1);
    return this.cassandra.queryEconomyTxHistory(
      params.userId,
      params.yyyymm,
      params.limit ?? 50
    );
  }

  public async fetchBroadcastLogsPage(params: {
    campaignId: string;
    dayBucket: string;
    limit?: number;
  }): Promise<BroadcastLogHistoryRecord[]> {
    if (!this.cassandra) {
      throw new Error("Cassandra client is not configured in RetrievalEngine.");
    }
    this.usageTracker?.recordAccess("broadcast_logs", `${params.campaignId}:${params.dayBucket}`, 1);
    return this.cassandra.queryBroadcastLogsByCampaign(
      params.campaignId,
      params.dayBucket,
      params.limit ?? 100
    );
  }

  // Chunked retrieval helper for controlled Parent -> Primary promotion of structured payloads
  public async fetchChunksForPromotion<T>(params: {
    chunkIds: string[];
    loadChunk: (chunkId: string, index: number) => Promise<T[]>;
    expectedSha256?: string;
    onChunk?: (chunk: T[], index: number) => Promise<void>;
  }): Promise<{ chunks: number; rows: number; sha256: string; verified: boolean }> {
    const collected: T[] = [];
    for (let i = 0; i < params.chunkIds.length; i++) {
      const batch = await params.loadChunk(params.chunkIds[i], i);
      if (params.onChunk) {
        await params.onChunk(batch, i);
      } else {
        collected.push(...batch);
      }
      if (params.expectedSha256 && params.onChunk) {
        collected.push(...batch);
      }
    }

    const sha256 = computeSha256Hex(JSON.stringify(collected));
    const verified = params.expectedSha256
      ? constantTimeHexEquals(params.expectedSha256, sha256)
      : true;
    return {
      chunks: params.chunkIds.length,
      rows: collected.length,
      sha256,
      verified,
    };
  }
}
