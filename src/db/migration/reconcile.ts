import { ShardRouter, EntityKey } from "../router/hash-ring";

export interface SkewReport {
  entityType: string;
  totalKeys: number;
  shardCount: number;
  counts: number[];
  min: number;
  max: number;
  mean: number;
  maxSkewPct: number;
}

export interface TableReconciliationTotals {
  rowCounts: Record<string, number>;
  sumUserBalance: number;
  sumBankBalance: number;
  sumInventoryQty: number;
  sumEconomyTxDelta: number;
  negativeBalanceUsers: number;
}

export interface ReconciliationResult {
  ok: boolean;
  mismatches: string[];
}

export const FK_SAFE_BACKFILL_ORDER: ReadonlyArray<{
  scope: "control" | "user" | "group" | "campaign";
  sourceDb: "core" | "ops";
  table: string;
  keyColumn?: string;
  hasOriginShardId: boolean;
}> = [
  { scope: "control", sourceDb: "core", table: "saved_settings", hasOriginShardId: false },
  { scope: "control", sourceDb: "core", table: "owner_audit_logs", hasOriginShardId: true },
  { scope: "control", sourceDb: "ops", table: "broadcast_wizards", hasOriginShardId: false },
  { scope: "user", sourceDb: "core", table: "users", keyColumn: "user_id", hasOriginShardId: false },
  { scope: "user", sourceDb: "core", table: "bank_accounts", keyColumn: "user_id", hasOriginShardId: false },
  { scope: "user", sourceDb: "core", table: "inventory", keyColumn: "user_id", hasOriginShardId: false },
  { scope: "user", sourceDb: "core", table: "mission_progress", keyColumn: "user_id", hasOriginShardId: false },
  { scope: "user", sourceDb: "core", table: "delivery_orders", keyColumn: "user_id", hasOriginShardId: false },
  { scope: "user", sourceDb: "core", table: "freelance_tasks", keyColumn: "user_id", hasOriginShardId: false },
  { scope: "user", sourceDb: "core", table: "user_businesses", keyColumn: "user_id", hasOriginShardId: true },
  { scope: "user", sourceDb: "core", table: "user_properties", keyColumn: "user_id", hasOriginShardId: true },
  { scope: "user", sourceDb: "core", table: "economy_transactions", keyColumn: "user_id", hasOriginShardId: true },
  { scope: "user", sourceDb: "core", table: "idempotency_keys", keyColumn: "owner_user_id", hasOriginShardId: false },
  { scope: "user", sourceDb: "core", table: "outbox_events", keyColumn: "aggregate_id", hasOriginShardId: true },
  { scope: "user", sourceDb: "ops", table: "broadcast_user_registry", keyColumn: "user_id", hasOriginShardId: false },
  { scope: "user", sourceDb: "ops", table: "force_sub_requests", keyColumn: "user_id", hasOriginShardId: false },
  { scope: "group", sourceDb: "core", table: "admins", keyColumn: "chat_id", hasOriginShardId: false },
  { scope: "group", sourceDb: "ops", table: "force_sub", keyColumn: "group_id", hasOriginShardId: false },
  { scope: "group", sourceDb: "ops", table: "force_sub_authorized", keyColumn: "group_id", hasOriginShardId: false },
  { scope: "group", sourceDb: "ops", table: "broadcast_chat_registry", keyColumn: "chat_id", hasOriginShardId: false },
  { scope: "group", sourceDb: "ops", table: "broadcast_group_members", keyColumn: "chat_id", hasOriginShardId: false },
  { scope: "campaign", sourceDb: "ops", table: "broadcast_campaigns", keyColumn: "id", hasOriginShardId: false },
  { scope: "campaign", sourceDb: "ops", table: "broadcast_recipients", keyColumn: "campaign_id", hasOriginShardId: false },
  { scope: "campaign", sourceDb: "ops", table: "broadcast_jobs", keyColumn: "campaign_id", hasOriginShardId: false },
  { scope: "campaign", sourceDb: "ops", table: "broadcast_logs", keyColumn: "campaign_id", hasOriginShardId: true },
];

export const BIGSERIAL_TABLES = [
  "economy_transactions",
  "outbox_events",
  "user_businesses",
  "user_properties",
  "owner_audit_logs",
  "broadcast_logs",
] as const;

export function analyzeRoutingSkew(
  router: ShardRouter,
  keys: EntityKey[],
  entityType: string
): SkewReport {
  const counts = router.computeDistribution(keys);
  const totalKeys = keys.length;
  const min = Math.min(...counts);
  const max = Math.max(...counts);
  const mean = totalKeys / router.shardCount;
  const maxSkewPct =
    mean > 0 ? Number((((Math.max(Math.abs(max - mean), Math.abs(mean - min))) / mean) * 100).toFixed(2)) : 0;

  return {
    entityType,
    totalKeys,
    shardCount: router.shardCount,
    counts,
    min,
    max,
    mean: Number(mean.toFixed(2)),
    maxSkewPct,
  };
}

export function resolveIdempotencyOwner(
  key: string,
  referenceToUserId: Map<string, number>
): number | null {
  const direct = referenceToUserId.get(key);
  if (direct !== undefined) return direct;
  return null;
}

export function compareReconciliationTotals(
  legacy: TableReconciliationTotals,
  sharded: TableReconciliationTotals
): ReconciliationResult {
  const mismatches: string[] = [];
  const allTables = new Set([
    ...Object.keys(legacy.rowCounts),
    ...Object.keys(sharded.rowCounts),
  ]);

  for (const tbl of Array.from(allTables).sort()) {
    const lCount = legacy.rowCounts[tbl] ?? 0;
    const sCount = sharded.rowCounts[tbl] ?? 0;
    if (lCount !== sCount) {
      mismatches.push(`row_count[${tbl}]: legacy=${lCount} sharded=${sCount}`);
    }
  }

  const numericChecks: Array<[string, number, number]> = [
    ["sumUserBalance", legacy.sumUserBalance, sharded.sumUserBalance],
    ["sumBankBalance", legacy.sumBankBalance, sharded.sumBankBalance],
    ["sumInventoryQty", legacy.sumInventoryQty, sharded.sumInventoryQty],
    ["sumEconomyTxDelta", legacy.sumEconomyTxDelta, sharded.sumEconomyTxDelta],
  ];
  for (const [label, lv, sv] of numericChecks) {
    if (lv !== sv) {
      mismatches.push(`${label}: legacy=${lv} sharded=${sv}`);
    }
  }

  if (sharded.negativeBalanceUsers > 0) {
    mismatches.push(`negativeBalanceUsers=${sharded.negativeBalanceUsers}`);
  }

  return { ok: mismatches.length === 0, mismatches };
}

export function buildSequenceResetSql(tableName: (typeof BIGSERIAL_TABLES)[number]): string {
  return `SELECT setval(pg_get_serial_sequence('${tableName}', 'id'), COALESCE((SELECT MAX(id) FROM ${tableName}), 1), (SELECT COUNT(*) > 0 FROM ${tableName}))`;
}
