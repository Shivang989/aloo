import dotenv from "dotenv";
import { Pool } from "pg";
import { loadArchitectureConfig, validateShardedConfig } from "../src/db/config";
import { ShardRouter } from "../src/db/router/hash-ring";
import { userKey, groupKey, campaignKey } from "../src/db/router/entity-keys";
import { buildShardPostgresPoolConfig } from "../src/db/clients/postgres-pool";
import {
  FK_SAFE_BACKFILL_ORDER,
  BIGSERIAL_TABLES,
  analyzeRoutingSkew,
  compareReconciliationTotals,
  resolveIdempotencyOwner,
  buildSequenceResetSql,
  TableReconciliationTotals,
} from "../src/db/migration/reconcile";

dotenv.config();

function urlFingerprint(raw: string): string {
  const u = new URL(raw);
  return `${u.hostname.replace("-pooler.", ".")}:${u.port || "5432"}${u.pathname}`;
}

async function readTotals(pools: Pool[]): Promise<TableReconciliationTotals> {
  const rowCounts: Record<string, number> = {};
  let sumUserBalance = 0;
  let sumBankBalance = 0;
  let sumInventoryQty = 0;
  let sumEconomyTxDelta = 0;
  let negativeBalanceUsers = 0;

  for (const spec of FK_SAFE_BACKFILL_ORDER) {
    rowCounts[spec.table] = 0;
  }

  for (const pool of pools) {
    for (const spec of FK_SAFE_BACKFILL_ORDER) {
      const check = await pool.query(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1 LIMIT 1",
        [spec.table]
      );
      if (check.rows.length === 0) continue;
      const cRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM ${spec.table}`);
      rowCounts[spec.table] += Number(cRes.rows[0]?.cnt ?? 0);
    }

    const hasUsers = await pool.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'users' LIMIT 1"
    );
    if (hasUsers.rows.length > 0) {
      const uRes = await pool.query(
        `SELECT COALESCE(SUM(balance), 0)::bigint AS bal,
                COALESCE(SUM(CASE WHEN balance < 0 THEN 1 ELSE 0 END), 0)::int AS neg
         FROM users`
      );
      sumUserBalance += Number(uRes.rows[0]?.bal ?? 0);
      negativeBalanceUsers += Number(uRes.rows[0]?.neg ?? 0);
    }

    const hasBank = await pool.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'bank_accounts' LIMIT 1"
    );
    if (hasBank.rows.length > 0) {
      const bRes = await pool.query("SELECT COALESCE(SUM(balance), 0)::bigint AS bal FROM bank_accounts");
      sumBankBalance += Number(bRes.rows[0]?.bal ?? 0);
    }

    const hasInv = await pool.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'inventory' LIMIT 1"
    );
    if (hasInv.rows.length > 0) {
      const iRes = await pool.query("SELECT COALESCE(SUM(quantity), 0)::bigint AS qty FROM inventory");
      sumInventoryQty += Number(iRes.rows[0]?.qty ?? 0);
    }

    const hasTx = await pool.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'economy_transactions' LIMIT 1"
    );
    if (hasTx.rows.length > 0) {
      const tRes = await pool.query("SELECT COALESCE(SUM(amount), 0)::bigint AS amt FROM economy_transactions");
      sumEconomyTxDelta += Number(tRes.rows[0]?.amt ?? 0);
    }
  }

  return {
    rowCounts,
    sumUserBalance,
    sumBankBalance,
    sumInventoryQty,
    sumEconomyTxDelta,
    negativeBalanceUsers,
  };
}

function chooseShard(
  spec: (typeof FK_SAFE_BACKFILL_ORDER)[number],
  row: Record<string, unknown>,
  router: ShardRouter,
  refToUser: Map<string, number>
): number {
  if (spec.scope === "control") return router.getControlShardId();
  if (spec.table === "idempotency_keys") {
    const owner = resolveIdempotencyOwner(String(row.key), refToUser);
    return owner === null ? router.getControlShardId() : router.getShardId(userKey(owner));
  }
  if (spec.table === "outbox_events") {
    const agg = row.aggregate_id;
    const numericId = agg === null || agg === undefined ? NaN : Number(agg);
    return Number.isInteger(numericId)
      ? router.getShardId(userKey(numericId))
      : router.getControlShardId();
  }
  if (spec.scope === "user" && spec.keyColumn) {
    return router.getShardId(userKey(Number(row[spec.keyColumn])));
  }
  if (spec.scope === "group" && spec.keyColumn) {
    return router.getShardId(groupKey(Number(row[spec.keyColumn])));
  }
  if (spec.scope === "campaign" && spec.keyColumn) {
    return router.getShardId(campaignKey(String(row[spec.keyColumn])));
  }
  return router.getControlShardId();
}

async function main(): Promise<void> {
  const modeArg = process.argv.find((a) => a.startsWith("--mode=")) || "--mode=dry-run";
  const mode = modeArg.split("=")[1] || "dry-run";
  if (mode !== "dry-run" && mode !== "backfill") {
    throw new Error(`Invalid --mode=${mode}. Use --mode=dry-run or --mode=backfill.`);
  }

  const coreUrl = (process.env.CORE_DATABASE_URL || "").trim();
  const opsUrl = (process.env.OPS_DATABASE_URL || "").trim();
  if (!coreUrl || !opsUrl) {
    throw new Error("Both CORE_DATABASE_URL and OPS_DATABASE_URL are required.");
  }

  const cfg = loadArchitectureConfig(process.env);
  const router = new ShardRouter({
    shardCount: cfg.postgres.shardCount,
    totalSlots: cfg.totalSlots,
    routingVersion: cfg.routingVersion,
    controlShardId: cfg.controlShardId,
  });

  const corePool = new Pool(buildShardPostgresPoolConfig(coreUrl, 2));
  const opsPool = new Pool(buildShardPostgresPoolConfig(opsUrl, 2));
  const shardPools: Pool[] = [];

  try {
    const userRows = await corePool.query("SELECT user_id FROM users ORDER BY user_id ASC");
    const chatRows = await opsPool.query("SELECT chat_id FROM broadcast_chat_registry ORDER BY chat_id ASC");
    const campRows = await opsPool.query("SELECT id FROM broadcast_campaigns ORDER BY id ASC");

    const skew = [
      analyzeRoutingSkew(router, userRows.rows.map((r) => userKey(Number(r.user_id))), "user"),
      analyzeRoutingSkew(router, chatRows.rows.map((r) => groupKey(Number(r.chat_id))), "group"),
      analyzeRoutingSkew(router, campRows.rows.map((r) => campaignKey(String(r.id))), "campaign"),
    ];
    const legacyTotals = await readTotals([corePool, opsPool]);

    if (mode === "dry-run") {
      console.log(
        JSON.stringify(
          {
            mode: "dry-run",
            routingVersion: cfg.routingVersion,
            shardCount: cfg.postgres.shardCount,
            skew,
            legacyTotals,
          },
          null,
          2
        )
      );
      return;
    }

    // Hard safety gate: never touch production endpoints during backfill
    if (process.env.ALLOW_SHARD_BACKFILL !== "1") {
      throw new Error("Refusing backfill: set ALLOW_SHARD_BACKFILL=1 explicitly.");
    }
    const cfgIssues = validateShardedConfig({ ...cfg, routingMode: "sharded_rw" });
    if (cfgIssues.length > 0) {
      throw new Error(`Invalid shard config: ${cfgIssues.join("; ")}`);
    }
    const legacyPrints = new Set([urlFingerprint(coreUrl), urlFingerprint(opsUrl)]);
    for (let i = 0; i < cfg.postgres.endpoints.length; i++) {
      const fp = urlFingerprint(cfg.postgres.endpoints[i]);
      if (legacyPrints.has(fp)) {
        throw new Error(`Refusing backfill: PG_SHARD_${i}_URL matches legacy production database.`);
      }
      shardPools.push(new Pool(buildShardPostgresPoolConfig(cfg.postgres.endpoints[i], 2)));
    }

    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < shardPools.length; i++) {
      await shardPools[i].query(
        `INSERT INTO shard_meta (id, shard_id, family, routing_version, total_slots, created_at, updated_at)
         VALUES (1, $1, 'postgres', $2, $3, $4, $4)
         ON CONFLICT (id) DO NOTHING`,
        [i, cfg.routingVersion, cfg.totalSlots, now]
      );
      const meta = await shardPools[i].query("SELECT shard_id, routing_version FROM shard_meta WHERE id = 1");
      if (Number(meta.rows[0]?.shard_id) !== i || meta.rows[0]?.routing_version !== cfg.routingVersion) {
        throw new Error(`shard_meta mismatch on target shard ${i}`);
      }
    }

    const refRes = await corePool.query(
      "SELECT reference_id, user_id FROM economy_transactions WHERE reference_id IS NOT NULL"
    );
    const refToUser = new Map<string, number>();
    for (const r of refRes.rows) {
      refToUser.set(String(r.reference_id), Number(r.user_id));
    }

    for (const spec of FK_SAFE_BACKFILL_ORDER) {
      const srcPool = spec.sourceDb === "core" ? corePool : opsPool;
      const rowsRes = await srcPool.query(`SELECT * FROM ${spec.table}`);
      for (const rawRow of rowsRes.rows) {
        const row = { ...rawRow } as Record<string, unknown>;
        const targetShard = chooseShard(spec, row, router, refToUser);
        if (spec.hasOriginShardId && row.origin_shard_id === undefined) {
          row.origin_shard_id = 0;
        }
        if (spec.table === "idempotency_keys" && row.owner_user_id === undefined) {
          row.owner_user_id = resolveIdempotencyOwner(String(row.key), refToUser);
        }
        const cols = Object.keys(row);
        const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(", ");
        const values = cols.map((c) => row[c]);
        await shardPools[targetShard].query(
          `INSERT INTO ${spec.table} (${cols.join(", ")}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values
        );
      }
    }

    for (const pool of shardPools) {
      for (const tbl of BIGSERIAL_TABLES) {
        await pool.query(buildSequenceResetSql(tbl));
      }
    }

    const shardedTotals = await readTotals(shardPools);
    const reconciliation = compareReconciliationTotals(legacyTotals, shardedTotals);
    console.log(
      JSON.stringify(
        {
          mode: "backfill",
          skew,
          legacyTotals,
          shardedTotals,
          reconciliation,
        },
        null,
        2
      )
    );
    if (!reconciliation.ok) {
      process.exitCode = 1;
    }
  } finally {
    await Promise.all([
      corePool.end().catch(() => undefined),
      opsPool.end().catch(() => undefined),
      ...shardPools.map((p) => p.end().catch(() => undefined)),
    ]);
  }
}

main().catch((err) => {
  console.error("migrate-to-shards failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
