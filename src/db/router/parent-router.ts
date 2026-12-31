import {
  CassandraParentClient,
  EconomyTxHistoryRecord,
  BroadcastLogHistoryRecord,
} from "../clients/cassandra-client";
import {
  SeaweedFsParentClient,
  ObjectStreamResult,
} from "../clients/seaweedfs-client";

export type DataTier = "primary" | "parent" | "promoting" | "demoting";
export type DataCategory = "active" | "historical" | "object" | "document";
export type ServingPath =
  | "primary_direct"
  | "parent_direct"
  | "parent_to_primary_promote";

export interface ServingDecisionInput {
  category: DataCategory;
  currentTier: DataTier;
  sizeBytes: number;
  recentAccessCount: number;
  ageSeconds: number;
  isBinaryObject: boolean;
}

export interface ServingDecision {
  path: ServingPath;
  target: "primary" | "cassandra" | "seaweedfs";
  reason: string;
}

export interface ParentRouterThresholds {
  largeObjectBytes: number;
  maxPromotableBytes: number;
  promoteAccessThreshold: number;
  historicalDirectAgeSec: number;
}

export const DEFAULT_PARENT_THRESHOLDS: ParentRouterThresholds = {
  largeObjectBytes: 256 * 1024, // 256 KiB
  maxPromotableBytes: 512 * 1024, // 512 KiB
  promoteAccessThreshold: 5,
  historicalDirectAgeSec: 90 * 86_400, // 90 days
};

export function selectServingPath(
  input: ServingDecisionInput,
  thresholds: Partial<ParentRouterThresholds> = {}
): ServingDecision {
  const t: ParentRouterThresholds = { ...DEFAULT_PARENT_THRESHOLDS, ...thresholds };

  // Large or binary objects stay on SeaweedFS direct serving (never copied into PG/Redis)
  if (input.isBinaryObject || input.category === "object") {
    if (input.currentTier === "parent" || input.sizeBytes >= t.largeObjectBytes) {
      return {
        path: "parent_direct",
        target: "seaweedfs",
        reason: "binary_or_large_object_streamed_directly",
      };
    }
    return {
      path: "primary_direct",
      target: "primary",
      reason: "small_hot_object_in_primary",
    };
  }

  if (input.currentTier === "parent") {
    if (
      input.recentAccessCount >= t.promoteAccessThreshold &&
      input.sizeBytes <= t.maxPromotableBytes
    ) {
      return {
        path: "parent_to_primary_promote",
        target: "primary",
        reason: "repeated_access_triggers_promotion",
      };
    }
    return {
      path: "parent_direct",
      target: "cassandra",
      reason: "historical_or_cold_parent_read",
    };
  }

  if (input.category === "historical" && input.ageSeconds >= t.historicalDirectAgeSec) {
    return {
      path: "parent_direct",
      target: "cassandra",
      reason: "aged_historical_query_routed_to_cassandra",
    };
  }

  return {
    path: "primary_direct",
    target: "primary",
    reason: "active_data_in_primary",
  };
}

export class ParentRouter {
  private readonly cassandra: CassandraParentClient | null;
  private readonly seaweed: SeaweedFsParentClient | null;
  private readonly thresholds: ParentRouterThresholds;

  constructor(params: {
    cassandra?: CassandraParentClient | null;
    seaweed?: SeaweedFsParentClient | null;
    thresholds?: Partial<ParentRouterThresholds>;
  }) {
    this.cassandra = params.cassandra ?? null;
    this.seaweed = params.seaweed ?? null;
    this.thresholds = { ...DEFAULT_PARENT_THRESHOLDS, ...params.thresholds };
  }

  public getCapabilities(): { cassandra: boolean; seaweedfs: boolean } {
    return {
      cassandra: this.cassandra !== null,
      seaweedfs: this.seaweed !== null,
    };
  }

  public decide(input: ServingDecisionInput): ServingDecision {
    return selectServingPath(input, this.thresholds);
  }

  public async serveEconomyHistory(params: {
    userId: number;
    yyyymm: number;
    ageSeconds: number;
    limit?: number;
    readPrimary: () => Promise<EconomyTxHistoryRecord[]>;
  }): Promise<{ decision: ServingDecision; rows: EconomyTxHistoryRecord[] }> {
    const decision = this.decide({
      category: "historical",
      currentTier: params.ageSeconds >= this.thresholds.historicalDirectAgeSec ? "parent" : "primary",
      sizeBytes: 1024,
      recentAccessCount: 1,
      ageSeconds: params.ageSeconds,
      isBinaryObject: false,
    });

    if (decision.path === "parent_direct" && this.cassandra) {
      const rows = await this.cassandra.queryEconomyTxHistory(
        params.userId,
        params.yyyymm,
        params.limit ?? 50
      );
      return { decision, rows };
    }

    const rows = await params.readPrimary();
    return { decision: { ...decision, path: "primary_direct", target: "primary" }, rows };
  }

  public async serveBroadcastLogs(params: {
    campaignId: string;
    dayBucket: string;
    ageSeconds: number;
    limit?: number;
    readPrimary: () => Promise<BroadcastLogHistoryRecord[]>;
  }): Promise<{ decision: ServingDecision; rows: BroadcastLogHistoryRecord[] }> {
    const decision = this.decide({
      category: "historical",
      currentTier: params.ageSeconds >= this.thresholds.historicalDirectAgeSec ? "parent" : "primary",
      sizeBytes: 1024,
      recentAccessCount: 1,
      ageSeconds: params.ageSeconds,
      isBinaryObject: false,
    });

    if (decision.path === "parent_direct" && this.cassandra) {
      const rows = await this.cassandra.queryBroadcastLogsByCampaign(
        params.campaignId,
        params.dayBucket,
        params.limit ?? 100
      );
      return { decision, rows };
    }

    const rows = await params.readPrimary();
    return { decision: { ...decision, path: "primary_direct", target: "primary" }, rows };
  }

  // Path B direct object streaming — bytes never pass through PostgreSQL or Redis.
  public async serveObjectStream(params: {
    storageLocation: string;
    sizeBytes: number;
    recentAccessCount: number;
  }): Promise<{ decision: ServingDecision; object: ObjectStreamResult }> {
    if (!this.seaweed) {
      throw new Error("SeaweedFS Parent client is not configured.");
    }
    const decision = this.decide({
      category: "object",
      currentTier: "parent",
      sizeBytes: params.sizeBytes,
      recentAccessCount: params.recentAccessCount,
      ageSeconds: 0,
      isBinaryObject: true,
    });
    const object = await this.seaweed.getObjectStream(params.storageLocation);
    return { decision, object };
  }
}
