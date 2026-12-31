import { describe, it, expect } from "vitest";
import { ShardRouter } from "../../src/db/router/hash-ring";
import { PostgresShardPool, PgPoolLike } from "../../src/db/clients/postgres-pool";
import { PostgresShardRouter } from "../../src/db/router/postgres-router";
import { userKey } from "../../src/db/router/entity-keys";
import { TransferSagaCoordinator } from "../../src/db/sagas/transfer-saga";
import {
  fanOutAcrossShards,
  queryGlobalBalanceLeaderboard,
  queryGlobalEconomyStats,
  GlobalLeaderboardResult,
} from "../../src/db/fanout/global-queries";

interface UserState {
  user_id: number;
  first_name: string;
  balance: number;
  kills: number;
  is_alive: number;
}

interface SagaRow {
  transfer_id: string;
  idempotency_key: string;
  from_user_id: number;
  to_user_id: number;
  from_shard_id: number;
  to_shard_id: number;
  amount: number;
  state: string;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
}

function createInMemoryShard(shardId: number) {
  const users = new Map<number, UserState>();
  const idem = new Map<string, string>();
  const sagas = new Map<string, SagaRow>();
  const txs: Array<{ user_id: number; tx_type: string; amount: number; reference_id: string }> = [];

  const query = async (sql: string, params: unknown[] = []): Promise<{ rows: any[] }> => {
    const s = sql.replace(/\s+/g, " ").trim();

    if (s.startsWith("BEGIN") || s.startsWith("COMMIT") || s.startsWith("ROLLBACK")) {
      return { rows: [] };
    }
    if (s === "SELECT 1") return { rows: [{ ok: 1 }] };
    if (s.includes("FROM shard_meta")) {
      return { rows: [{ shard_id: shardId, family: "postgres", routing_version: "v1" }] };
    }
    if (s.startsWith("SELECT 1 FROM idempotency_keys")) {
      return { rows: idem.has(String(params[0])) ? [{ ok: 1 }] : [] };
    }
    if (s.startsWith("INSERT INTO idempotency_keys")) {
      const k = String(params[0]);
      if (idem.has(k)) return { rows: [] };
      const status = s.includes("'pending'") ? "pending" : "completed";
      idem.set(k, status);
      return { rows: [{ key: k }] };
    }
    if (s.startsWith("UPDATE idempotency_keys SET status =")) {
      const k = String(params[0]);
      if (idem.has(k)) {
        idem.set(k, s.includes("'rolled_back'") ? "rolled_back" : "completed");
      }
      return { rows: [] };
    }
    if (s.startsWith("INSERT INTO users")) {
      const uid = Number(params[0]);
      if (!users.has(uid)) {
        users.set(uid, {
          user_id: uid,
          first_name: `U${uid}`,
          balance: Number(params[1]),
          kills: 0,
          is_alive: 1,
        });
      }
      return { rows: [] };
    }
    if (s.includes("FROM users WHERE user_id = ANY")) {
      const ids = (params[0] as number[]).map(Number).sort((a, b) => a - b);
      return { rows: ids.map((id) => users.get(id)).filter(Boolean) };
    }
    if (s.includes("FROM users WHERE user_id = $1")) {
      const row = users.get(Number(params[0]));
      return { rows: row ? [row] : [] };
    }
    if (s.startsWith("UPDATE users SET balance = balance - $1")) {
      const row = users.get(Number(params[2]));
      if (row) row.balance -= Number(params[0]);
      return { rows: [] };
    }
    if (s.startsWith("UPDATE users SET balance = balance + $1")) {
      const row = users.get(Number(params[2]));
      if (row) row.balance += Number(params[0]);
      return { rows: [] };
    }
    if (s.startsWith("INSERT INTO economy_transactions")) {
      if (s.includes(", ($1, $8, 'transfer_in'")) {
        txs.push({
          user_id: Number(params[1]),
          tx_type: "transfer_out",
          amount: Number(params[2]),
          reference_id: String(params[5]),
        });
        txs.push({
          user_id: Number(params[7]),
          tx_type: "transfer_in",
          amount: Number(params[8]),
          reference_id: String(params[5]),
        });
      } else {
        const txType = s.includes("transfer_out")
          ? "transfer_out"
          : s.includes("transfer_refund")
            ? "transfer_refund"
            : "transfer_in";
        txs.push({
          user_id: Number(params[1]),
          tx_type: txType,
          amount: Number(params[2]),
          reference_id: String(params[5]),
        });
      }
      return { rows: [] };
    }
    if (s.startsWith("INSERT INTO cross_shard_transfers")) {
      const row: SagaRow = {
        transfer_id: String(params[0]),
        idempotency_key: String(params[1]),
        from_user_id: Number(params[2]),
        to_user_id: Number(params[3]),
        from_shard_id: Number(params[4]),
        to_shard_id: Number(params[5]),
        amount: Number(params[6]),
        state: "REMOTE_PENDING",
        attempts: 0,
        next_attempt_at: Number(params[8]),
        last_error: null,
      };
      sagas.set(row.transfer_id, row);
      return { rows: [] };
    }
    if (s.startsWith("SELECT state FROM cross_shard_transfers")) {
      const row = sagas.get(String(params[0]));
      return { rows: row ? [{ state: row.state }] : [] };
    }
    if (s.includes("FROM cross_shard_transfers WHERE state IN ('REMOTE_PENDING', 'COMPENSATING')")) {
      const now = Number(params[0]);
      const lim = Number(params[1]);
      const due = Array.from(sagas.values())
        .filter(
          (r) =>
            (r.state === "REMOTE_PENDING" || r.state === "COMPENSATING") &&
            r.next_attempt_at <= now
        )
        .slice(0, lim);
      return { rows: due };
    }
    if (s.startsWith("UPDATE cross_shard_transfers SET state = 'COMPLETED'")) {
      const row = sagas.get(String(params[0]));
      if (row && (row.state === "REMOTE_PENDING" || row.state === "INITIATED")) {
        row.state = "COMPLETED";
        row.last_error = null;
      }
      return { rows: [] };
    }
    if (s.startsWith("UPDATE cross_shard_transfers SET state = 'COMPENSATING'")) {
      const row = sagas.get(String(params[0]));
      if (row && row.state === "REMOTE_PENDING") {
        row.state = "COMPENSATING";
        row.last_error = String(params[1]);
      }
      return { rows: [] };
    }
    if (s.startsWith("UPDATE cross_shard_transfers SET state = 'ROLLED_BACK'")) {
      const row = sagas.get(String(params[0]));
      if (row) {
        row.state = "ROLLED_BACK";
        row.last_error = String(params[1]);
      }
      return { rows: [] };
    }
    if (s.startsWith("UPDATE cross_shard_transfers SET state = $2")) {
      const row = sagas.get(String(params[0]));
      if (row && row.state === "REMOTE_PENDING") {
        row.state = String(params[1]);
        row.attempts = Number(params[2]);
        row.next_attempt_at = Number(params[3]);
        row.last_error = String(params[4]);
      }
      return { rows: [] };
    }
    if (s.startsWith("SELECT user_id, first_name, balance, kills FROM users")) {
      const lim = Number(params[0]);
      const sorted = Array.from(users.values())
        .sort((a, b) => (b.balance !== a.balance ? b.balance - a.balance : a.user_id - b.user_id))
        .slice(0, lim);
      return { rows: sorted };
    }
    if (s.includes("AS user_count") && s.includes("AS total_balance")) {
      let total = 0;
      let neg = 0;
      for (const u of users.values()) {
        total += u.balance;
        if (u.balance < 0) neg += 1;
      }
      return { rows: [{ user_count: users.size, total_balance: total, neg_count: neg }] };
    }
    throw new Error(`Unhandled mock SQL on shard ${shardId}: ${s}`);
  };

  const pool: PgPoolLike = {
    query,
    connect: async () => ({ query, release: () => undefined }) as any,
    end: async () => undefined,
  };

  return { users, idem, sagas, txs, pool };
}

async function setupRouter(shardCount = 8) {
  const shards = Array.from({ length: shardCount }, (_, i) => createInMemoryShard(i));
  const pool = new PostgresShardPool({
    endpoints: shards.map((_s, i) => `postgresql://dev:p@127.0.0.1:${15432 + i}/s${i}?sslmode=disable`),
    routingVersion: "v1",
    poolFactory: (_u, idx) => shards[idx].pool,
  });
  await pool.initAll({ verifyShardMeta: true });
  const ring = new ShardRouter({ shardCount, totalSlots: 1024, routingVersion: "v1" });
  return { shards, pgRouter: new PostgresShardRouter(ring, pool) };
}

function findPair(ring: ShardRouter, sameShard: boolean): [number, number] {
  const first = 1000;
  const targetShard = ring.getShardId(userKey(first));
  for (let id = 1001; id < 2000; id++) {
    const s = ring.getShardId(userKey(id));
    if (sameShard ? s === targetShard : s !== targetShard) return [first, id];
  }
  throw new Error("Could not find test user pair");
}

describe("Architecture Step 5: Transfer Saga & Bounded Fan-Out", () => {
  it("executes same-shard transfer atomically and protects duplicate keys", async () => {
    const { shards, pgRouter } = await setupRouter(8);
    const [u1, u2] = findPair(pgRouter.router, true);
    const shardIdx = pgRouter.routeKey(userKey(u1));
    shards[shardIdx].users.set(u1, { user_id: u1, first_name: "A", balance: 500, kills: 0, is_alive: 1 });
    shards[shardIdx].users.set(u2, { user_id: u2, first_name: "B", balance: 100, kills: 0, is_alive: 1 });

    const coord = new TransferSagaCoordinator(pgRouter);
    expect(
      await coord.executeTransferMoney({ senderId: u1, targetId: u2, amount: 900, idempotencyKey: "k_fail" })
    ).toEqual({ status: "insufficient_balance", balance: 500 });
    expect(shards[shardIdx].idem.has("k_fail")).toBe(false);

    const res = await coord.executeTransferMoney({
      senderId: u1,
      targetId: u2,
      amount: 200,
      idempotencyKey: "k_same_1",
    });
    expect(res.status).toBe("ok");
    if (res.status === "ok") expect(res.mode).toBe("single_shard");
    expect(shards[shardIdx].users.get(u1)!.balance).toBe(300);
    expect(shards[shardIdx].users.get(u2)!.balance).toBe(300);

    expect(
      await coord.executeTransferMoney({ senderId: u1, targetId: u2, amount: 200, idempotencyKey: "k_same_1" })
    ).toEqual({ status: "duplicate" });
  });

  it("handles cross-shard transfer happy path, retry reconciliation, and permanent rollback", async () => {
    const { shards, pgRouter } = await setupRouter(8);
    const [sender, receiver] = findPair(pgRouter.router, false);
    const sIdx = pgRouter.routeKey(userKey(sender));
    const rIdx = pgRouter.routeKey(userKey(receiver));
    shards[sIdx].users.set(sender, { user_id: sender, first_name: "S", balance: 1000, kills: 0, is_alive: 1 });
    shards[rIdx].users.set(receiver, { user_id: receiver, first_name: "R", balance: 100, kills: 0, is_alive: 1 });

    let clock = 1000;
    const coord = new TransferSagaCoordinator(pgRouter, { nowSec: () => clock });

    // 1. Happy path
    const okRes = await coord.executeTransferMoney({
      senderId: sender,
      targetId: receiver,
      amount: 250,
      idempotencyKey: "k_x_ok",
    });
    expect(okRes.status).toBe("ok");
    if (okRes.status === "ok") expect(okRes.mode).toBe("cross_shard");
    expect(shards[sIdx].users.get(sender)!.balance).toBe(750);
    expect(shards[rIdx].users.get(receiver)!.balance).toBe(350);

    // 2. Transient failure -> pending_retry -> reconcile completes without double credit
    let failOnce = true;
    const retryCoord = new TransferSagaCoordinator(pgRouter, {
      nowSec: () => clock,
      receiverCreditFn: async (p) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("receiver_timeout");
        }
        shards[p.toShardId].users.get(p.toUserId)!.balance += p.amount;
        return { status: "applied" };
      },
    });
    const retryRes = await retryCoord.executeTransferMoney({
      senderId: sender,
      targetId: receiver,
      amount: 150,
      idempotencyKey: "k_x_retry",
    });
    expect(retryRes.status).toBe("pending_retry");
    expect(shards[sIdx].users.get(sender)!.balance).toBe(600);
    clock += 20;
    const rec = await retryCoord.reconcilePendingSagas(sIdx);
    expect(rec.completed).toBe(1);
    expect(shards[rIdx].users.get(receiver)!.balance).toBe(500);

    // 3. Permanent rejection -> compensating refund rolled back once
    const rejectCoord = new TransferSagaCoordinator(pgRouter, {
      nowSec: () => clock,
      receiverCreditFn: async () => ({ status: "rejected_permanent", reason: "receiver_banned" }),
    });
    const rbRes = await rejectCoord.executeTransferMoney({
      senderId: sender,
      targetId: receiver,
      amount: 100,
      idempotencyKey: "k_x_rb",
    });
    expect(rbRes.status).toBe("rolled_back");
    expect(shards[sIdx].users.get(sender)!.balance).toBe(600);
    expect(shards[rIdx].users.get(receiver)!.balance).toBe(500);
  });

  it("merges bounded global fan-out queries and degrades cleanly on shard failure or timeout", async () => {
    const { shards, pgRouter } = await setupRouter(4);
    shards[0].users.set(1, { user_id: 1, first_name: "A", balance: 900, kills: 1, is_alive: 1 });
    shards[1].users.set(2, { user_id: 2, first_name: "B", balance: 1200, kills: 2, is_alive: 1 });
    shards[2].users.set(3, { user_id: 3, first_name: "C", balance: 900, kills: 0, is_alive: 1 });
    shards[3].users.set(4, { user_id: 4, first_name: "D", balance: 300, kills: 0, is_alive: 1 });

    let cached: GlobalLeaderboardResult | null = null;
    const lb = await queryGlobalBalanceLeaderboard(pgRouter, {
      limit: 3,
      getCached: async () => cached,
      setCached: async (v) => {
        cached = v;
      },
    });
    expect(lb.partial).toBe(false);
    expect(lb.entries.map((e) => e.userId)).toEqual([2, 1, 3]);
    expect((await queryGlobalBalanceLeaderboard(pgRouter, { getCached: async () => cached })).fromCache).toBe(true);

    const stats = await queryGlobalEconomyStats(pgRouter);
    expect(stats.totalUsers).toBe(4);
    expect(stats.totalBalance).toBe(3300);
    expect(stats.partial).toBe(false);

    // Timeout / failure isolation on shard 2
    const fo = await fanOutAcrossShards(
      [0, 1, 2, 3],
      async (sid) => {
        if (sid === 2) {
          await new Promise((r) => setTimeout(r, 400));
        }
        return sid;
      },
      { timeoutMs: 100, concurrency: 2 }
    );
    expect(fo.partial).toBe(true);
    expect(fo.failedShards).toEqual([2]);
    expect(fo.values.map((v) => v.shardId).sort()).toEqual([0, 1, 3]);
  });
});
