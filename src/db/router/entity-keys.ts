import type { EntityKey } from "./hash-ring";

// Entity ownership helpers aligned with Step 1 verified transaction boundaries.
export const userKey = (userId: number | bigint | string): EntityKey => ({
  entityType: "user",
  entityId: userId,
});

// Covers admins, force_sub, force_sub_authorized, broadcast_chat_registry, broadcast_group_members
export const groupKey = (chatId: number | bigint | string): EntityKey => ({
  entityType: "group",
  entityId: chatId,
});

// Co-locates broadcast_campaigns, broadcast_recipients, broadcast_jobs, broadcast_logs
export const campaignKey = (campaignId: string): EntityKey => ({
  entityType: "campaign",
  entityId: campaignId,
});

export const settingKey = (key: string): EntityKey => ({
  entityType: "setting",
  entityId: key,
});

export const marketItemKey = (itemId: string): EntityKey => ({
  entityType: "market",
  entityId: itemId.trim().toLowerCase(),
});

export const leaderboardKey = (boardType: string): EntityKey => ({
  entityType: "lb",
  entityId: boardType.trim().toLowerCase(),
});

export const shardWorkerKey = (shardId: number): EntityKey => ({
  entityType: "shard",
  entityId: shardId,
});

// Standardized Redis key builders matching their routing key scope
export const redisKeys = {
  userRateLimit: (userId: number | bigint | string) => `rl:cmd:${userId}`,
  marketClickGuard: (userId: number | bigint | string, itemId: string) =>
    `mkt:buy_guard:${userId}:${itemId.toLowerCase()}`,
  forceSubVerified: (groupId: number | bigint | string, userId: number | bigint | string) =>
    `fsub:verified:${groupId}:${userId}`,
  forceSubVerifiedPrefix: (groupId: number | bigint | string) =>
    `fsub:verified:${groupId}:`,
  settingCache: (key: string) => `settings:${key}`,
  leaderboardCache: (boardType: string) => `lb:${boardType.toLowerCase()}`,
  outboxLease: (shardId: number) => `worker:outbox:shard:${shardId}:lease`,
  outboxWake: (shardId: number) => `worker:outbox:shard:${shardId}:wake`,
  broadcastLease: (shardId: number) => `worker:broadcast:shard:${shardId}:lease`,
  broadcastWake: (shardId: number) => `worker:broadcast:shard:${shardId}:wake`,
};
