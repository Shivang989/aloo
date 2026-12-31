import type { DataCategory, DataTier } from "../db/router/parent-router";

export type TieringAction =
  | "keep_primary"
  | "demote_to_parent"
  | "promote_to_primary"
  | "serve_direct_parent"
  | "defer_cooldown";

export interface CategoryTierPolicy {
  smallMaxBytes: number;
  largeMinBytes: number;
  maxPromotableBytes: number;
  // Separate demotion vs promotion thresholds prevent tier oscillation (hysteresis)
  smallColdInactivitySec: number;
  largeColdInactivitySec: number;
  promoteAccessThreshold: number;
  hotKeepAccessThreshold: number;
  minMigrationCooldownSec: number;
  pruneGracePeriodSec: number;
}

export interface TierEvaluationInput {
  category: DataCategory;
  currentTier: DataTier;
  sizeBytes: number;
  accessCountWindow: number;
  lastAccessAt: number | null;
  lastTransitionAt: number | null;
  isBinaryObject: boolean;
  nowSec?: number;
}

export interface TierEvaluationDecision {
  action: TieringAction;
  targetTier: "primary" | "parent";
  reason: string;
  inactiveSeconds: number;
}

export const DEFAULT_TIER_POLICIES: Record<DataCategory, CategoryTierPolicy> = {
  active: {
    smallMaxBytes: 16 * 1024,
    largeMinBytes: 256 * 1024,
    maxPromotableBytes: 512 * 1024,
    smallColdInactivitySec: 180 * 86_400, // 180d
    largeColdInactivitySec: 30 * 86_400, // 30d
    promoteAccessThreshold: 6,
    hotKeepAccessThreshold: 3,
    minMigrationCooldownSec: 7 * 86_400,
    pruneGracePeriodSec: 7 * 86_400,
  },
  historical: {
    smallMaxBytes: 16 * 1024,
    largeMinBytes: 256 * 1024,
    maxPromotableBytes: 256 * 1024,
    smallColdInactivitySec: 90 * 86_400, // 90d
    largeColdInactivitySec: 14 * 86_400, // 14d
    promoteAccessThreshold: 8,
    hotKeepAccessThreshold: 4,
    minMigrationCooldownSec: 7 * 86_400,
    pruneGracePeriodSec: 14 * 86_400,
  },
  document: {
    smallMaxBytes: 32 * 1024,
    largeMinBytes: 256 * 1024,
    maxPromotableBytes: 512 * 1024,
    smallColdInactivitySec: 120 * 86_400, // 120d
    largeColdInactivitySec: 21 * 86_400, // 21d
    promoteAccessThreshold: 5,
    hotKeepAccessThreshold: 2,
    minMigrationCooldownSec: 7 * 86_400,
    pruneGracePeriodSec: 7 * 86_400,
  },
  object: {
    smallMaxBytes: 64 * 1024,
    largeMinBytes: 256 * 1024,
    maxPromotableBytes: 0, // Binary bytes stay in SeaweedFS; do not promote into PG/Redis
    smallColdInactivitySec: 30 * 86_400,
    largeColdInactivitySec: 7 * 86_400,
    promoteAccessThreshold: Number.MAX_SAFE_INTEGER,
    hotKeepAccessThreshold: 10,
    minMigrationCooldownSec: 3 * 86_400,
    pruneGracePeriodSec: 7 * 86_400,
  },
};

export class TieringEngine {
  private readonly policies: Record<DataCategory, CategoryTierPolicy>;

  constructor(overrides: Partial<Record<DataCategory, Partial<CategoryTierPolicy>>> = {}) {
    this.policies = {
      active: { ...DEFAULT_TIER_POLICIES.active, ...overrides.active },
      historical: { ...DEFAULT_TIER_POLICIES.historical, ...overrides.historical },
      document: { ...DEFAULT_TIER_POLICIES.document, ...overrides.document },
      object: { ...DEFAULT_TIER_POLICIES.object, ...overrides.object },
    };
  }

  public getPolicy(category: DataCategory): CategoryTierPolicy {
    return this.policies[category];
  }

  public evaluate(input: TierEvaluationInput): TierEvaluationDecision {
    const policy = this.policies[input.category];
    const now = input.nowSec ?? Math.floor(Date.now() / 1000);
    const inactiveSeconds =
      input.lastAccessAt === null ? 0 : Math.max(0, now - input.lastAccessAt);

    if (
      input.currentTier === "promoting" ||
      input.currentTier === "demoting"
    ) {
      return {
        action: "defer_cooldown",
        targetTier: input.currentTier === "promoting" ? "primary" : "parent",
        reason: "migration_already_in_progress",
        inactiveSeconds,
      };
    }

    if (
      input.lastTransitionAt !== null &&
      now - input.lastTransitionAt < policy.minMigrationCooldownSec
    ) {
      return {
        action: "defer_cooldown",
        targetTier: input.currentTier,
        reason: "cooldown_window_active",
        inactiveSeconds,
      };
    }

    const isLarge = input.sizeBytes >= policy.largeMinBytes;

    // Currently in Primary
    if (input.currentTier === "primary") {
      if (input.accessCountWindow >= policy.hotKeepAccessThreshold) {
        if (input.isBinaryObject && isLarge) {
          return {
            action: "demote_to_parent",
            targetTier: "parent",
            reason: "large_binary_belongs_in_seaweedfs",
            inactiveSeconds,
          };
        }
        return {
          action: "keep_primary",
          targetTier: "primary",
          reason: isLarge ? "large_frequently_accessed_primary" : "small_frequently_accessed_primary",
          inactiveSeconds,
        };
      }

      const thresholdSec = isLarge
        ? policy.largeColdInactivitySec
        : policy.smallColdInactivitySec;
      if (input.lastAccessAt !== null && inactiveSeconds >= thresholdSec) {
        return {
          action: "demote_to_parent",
          targetTier: "parent",
          reason: isLarge ? "large_inactive_early_demotion" : "small_rarely_accessed_demotion",
          inactiveSeconds,
        };
      }

      return {
        action: "keep_primary",
        targetTier: "primary",
        reason: "within_primary_inactivity_grace_period",
        inactiveSeconds,
      };
    }

    // Currently in Parent
    if (
      !input.isBinaryObject &&
      input.category !== "object" &&
      input.sizeBytes <= policy.maxPromotableBytes &&
      input.accessCountWindow >= policy.promoteAccessThreshold
    ) {
      return {
        action: "promote_to_primary",
        targetTier: "primary",
        reason: "repeated_parent_access_above_promote_threshold",
        inactiveSeconds,
      };
    }

    return {
      action: "serve_direct_parent",
      targetTier: "parent",
      reason: input.isBinaryObject
        ? "binary_served_directly_from_seaweedfs"
        : "occasional_parent_access_served_directly",
      inactiveSeconds,
    };
  }
}
