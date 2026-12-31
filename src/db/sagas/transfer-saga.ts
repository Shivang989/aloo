import crypto from "crypto";
import type { PoolClient } from "pg";
import { BOT_SETTINGS } from "../../settings/bot-settings";
import { PostgresShardRouter } from "../router/postgres-router";
import { userKey } from "../router/entity-keys";

export type SagaState =
  | "INITIATED"
  | "REMOTE_PENDING"
  | "COMPLETED"
  | "COMPENSATING"
  | "ROLLED_BACK"
  | "FAILED_MANUAL";

export type TransferSagaResult =
  | {
      status: "ok";
      mode: "single_shard" | "cross_shard";
      transferId: string;
      fromShardId: number;
      toShardId: number;
      senderNewBalance: number;
    }
  | { status: "pending_retry"; transferId: string; fromShardId: number; toShardId: number; error: string }
  | { status: "rolled_back"; transferId: string; fromShardId: number; toShardId: number; reason: string }
  | { status: "sender_dead" }
  | { status: "insufficient_balance"; balance: number }
  | { status: "duplicate" }
  | { status: "invalid_input"; reason: string };

export interface ReceiverCreditOutcome {
  status: "applied" | "duplicate_applied" | "rejected_permanent";
  reason?: string;
}

export interface TransferSagaOptions {
  maxAttempts?: number;
  nowSec?: () => number;
  receiverCreditFn?: (params: {
    transferId: string;
    toUserId: number;
    toShardId: number;
    amount: number;
    now: number;
  }) => Promise<ReceiverCreditOutcome>;
}

const DEFAULT_MAX_ATTEMPTS = 5;

function backoffSeconds(attempts: number): number {
  return Math.min(300, Math.pow(2, Math.max(1, attempts)) * 5);
}

async function ensureUserRow(
  client: PoolClient,
  userId: number,
  now: number
): Promise<void> {
  await client.query(
    `INSERT INTO users (user_id, balance, ammo, kills, is_alive, protected_until, last_daily, created_at, updated_at)
     VALUES ($1, $2, 0, 0, 1, 0, 0, $3, $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, BOT_SETTINGS.STARTING_BALANCE, now]
  );
}

export class TransferSagaCoordinator {
  private readonly pgRouter: PostgresShardRouter;
  private readonly maxAttempts: number;
  private readonly nowSec: () => number;
  private readonly receiverCreditFn: NonNullable<TransferSagaOptions["receiverCreditFn"]>;

  constructor(pgRouter: PostgresShardRouter, options: TransferSagaOptions = {}) {
    this.pgRouter = pgRouter;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.receiverCreditFn =
      options.receiverCreditFn ?? ((params) => this.applyReceiverCreditDefault(params));
  }

  public async executeTransferMoney(params: {
    senderId: number;
    targetId: number;
    amount: number;
    idempotencyKey: string;
  }): Promise<TransferSagaResult> {
    const { senderId, targetId, amount } = params;
    const idempotencyKey = params.idempotencyKey.trim();

    if (!idempotencyKey) {
      return { status: "invalid_input", reason: "missing_idempotency_key" };
    }
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return { status: "invalid_input", reason: "invalid_amount" };
    }
    if (senderId === targetId) {
      return { status: "invalid_input", reason: "self_transfer_not_allowed" };
    }

    const fromShardId = this.pgRouter.routeKey(userKey(senderId));
    const toShardId = this.pgRouter.routeKey(userKey(targetId));
    const transferId = `tx_${crypto.randomBytes(12).toString("hex")}`;
    const now = this.nowSec();

    // Path 1: Same-shard atomic single transaction
    if (fromShardId === toShardId) {
      return this.pgRouter.withTransactionForKey(userKey(senderId), async (client, shardId) => {
        const dup = await client.query(
          "SELECT 1 FROM idempotency_keys WHERE key = $1 LIMIT 1",
          [idempotencyKey]
        );
        if (dup.rows.length > 0) return { status: "duplicate" };

        await ensureUserRow(client, senderId, now);
        await ensureUserRow(client, targetId, now);

        const lockRes = await client.query(
          "SELECT user_id, balance, is_alive FROM users WHERE user_id = ANY($1::bigint[]) ORDER BY user_id ASC FOR UPDATE",
          [[senderId, targetId]]
        );
        const senderRow = lockRes.rows.find((r) => Number(r.user_id) === senderId);
        const targetRow = lockRes.rows.find((r) => Number(r.user_id) === targetId);
        if (!senderRow || Number(senderRow.is_alive) === 0) {
          return { status: "sender_dead" };
        }
        const senderBal = Number(senderRow.balance ?? 0);
        const targetBal = Number(targetRow?.balance ?? 0);
        if (senderBal < amount) {
          return { status: "insufficient_balance", balance: senderBal };
        }

        const idem = await client.query(
          `INSERT INTO idempotency_keys (key, owner_user_id, operation, status, created_at)
           VALUES ($1, $2, 'transfer_money', 'completed', $3)
           ON CONFLICT (key) DO NOTHING
           RETURNING key`,
          [idempotencyKey, senderId, now]
        );
        if (idem.rows.length === 0) return { status: "duplicate" };

        await client.query(
          "UPDATE users SET balance = balance - $1, updated_at = $2 WHERE user_id = $3",
          [amount, now, senderId]
        );
        await client.query(
          "UPDATE users SET balance = balance + $1, updated_at = $2 WHERE user_id = $3",
          [amount, now, targetId]
        );
        await client.query(
          `INSERT INTO economy_transactions (origin_shard_id, user_id, tx_type, amount, balance_before, balance_after, reference_id, created_at)
           VALUES ($1, $2, 'transfer_out', $3, $4, $5, $6, $7),
                  ($1, $8, 'transfer_in', $9, $10, $11, $6, $7)`,
          [
            shardId,
            senderId,
            -amount,
            senderBal,
            senderBal - amount,
            transferId,
            now,
            targetId,
            amount,
            targetBal,
            targetBal + amount,
          ]
        );

        return {
          status: "ok",
          mode: "single_shard",
          transferId,
          fromShardId: shardId,
          toShardId: shardId,
          senderNewBalance: senderBal - amount,
        };
      });
    }

    // Path 2: Cross-shard durable saga rooted on sender shard
    const step1 = await this.pgRouter.withTransactionForKey(
      userKey(senderId),
      async (client, shardId) => {
        const dup = await client.query(
          "SELECT 1 FROM idempotency_keys WHERE key = $1 LIMIT 1",
          [idempotencyKey]
        );
        if (dup.rows.length > 0) return { status: "duplicate" as const };

        await ensureUserRow(client, senderId, now);
        const lockRes = await client.query(
          "SELECT user_id, balance, is_alive FROM users WHERE user_id = $1 FOR UPDATE",
          [senderId]
        );
        const senderRow = lockRes.rows[0];
        if (!senderRow || Number(senderRow.is_alive) === 0) {
          return { status: "sender_dead" as const };
        }
        const senderBal = Number(senderRow.balance ?? 0);
        if (senderBal < amount) {
          return { status: "insufficient_balance" as const, balance: senderBal };
        }

        const idem = await client.query(
          `INSERT INTO idempotency_keys (key, owner_user_id, operation, status, created_at)
           VALUES ($1, $2, 'transfer_money', 'pending', $3)
           ON CONFLICT (key) DO NOTHING
           RETURNING key`,
          [idempotencyKey, senderId, now]
        );
        if (idem.rows.length === 0) return { status: "duplicate" as const };

        const senderNewBalance = senderBal - amount;
        await client.query(
          "UPDATE users SET balance = balance - $1, updated_at = $2 WHERE user_id = $3",
          [amount, now, senderId]
        );
        await client.query(
          `INSERT INTO economy_transactions (origin_shard_id, user_id, tx_type, amount, balance_before, balance_after, reference_id, created_at)
           VALUES ($1, $2, 'transfer_out', $3, $4, $5, $6, $7)`,
          [shardId, senderId, -amount, senderBal, senderNewBalance, transferId, now]
        );
        await client.query(
          `INSERT INTO cross_shard_transfers (
             transfer_id, idempotency_key, saga_type, from_user_id, to_user_id,
             from_shard_id, to_shard_id, amount, payload, state, attempts, next_attempt_at,
             created_at, updated_at
           )
           VALUES ($1, $2, 'transfer_money', $3, $4, $5, $6, $7, $8::jsonb, 'REMOTE_PENDING', 0, $9, $9, $9)`,
          [
            transferId,
            idempotencyKey,
            senderId,
            targetId,
            shardId,
            toShardId,
            amount,
            JSON.stringify({}),
            now,
          ]
        );

        return { status: "debited" as const, senderNewBalance };
      }
    );

    if (step1.status !== "debited") return step1;

    return this.driveRemoteStep({
      transferId,
      idempotencyKey,
      fromUserId: senderId,
      toUserId: targetId,
      fromShardId,
      toShardId,
      amount,
      senderNewBalance: step1.senderNewBalance,
      priorAttempts: 0,
    });
  }

  private async applyReceiverCreditDefault(params: {
    transferId: string;
    toUserId: number;
    toShardId: number;
    amount: number;
    now: number;
  }): Promise<ReceiverCreditOutcome> {
    const rxKey = `saga_rx:${params.transferId}`;
    return this.pgRouter.pool.withTransaction(params.toShardId, async (client) => {
      const idem = await client.query(
        `INSERT INTO idempotency_keys (key, owner_user_id, operation, status, created_at)
         VALUES ($1, $2, 'transfer_money_rx', 'completed', $3)
         ON CONFLICT (key) DO NOTHING
         RETURNING key`,
        [rxKey, params.toUserId, params.now]
      );
      if (idem.rows.length === 0) {
        return { status: "duplicate_applied" };
      }

      await ensureUserRow(client, params.toUserId, params.now);
      const lockRes = await client.query(
        "SELECT balance FROM users WHERE user_id = $1 FOR UPDATE",
        [params.toUserId]
      );
      const targetBal = Number(lockRes.rows[0]?.balance ?? 0);

      await client.query(
        "UPDATE users SET balance = balance + $1, updated_at = $2 WHERE user_id = $3",
        [params.amount, params.now, params.toUserId]
      );
      await client.query(
        `INSERT INTO economy_transactions (origin_shard_id, user_id, tx_type, amount, balance_before, balance_after, reference_id, created_at)
         VALUES ($1, $2, 'transfer_in', $3, $4, $5, $6, $7)`,
        [
          params.toShardId,
          params.toUserId,
          params.amount,
          targetBal,
          targetBal + params.amount,
          params.transferId,
          params.now,
        ]
      );
      return { status: "applied" };
    });
  }

  private async driveRemoteStep(params: {
    transferId: string;
    idempotencyKey: string;
    fromUserId: number;
    toUserId: number;
    fromShardId: number;
    toShardId: number;
    amount: number;
    senderNewBalance: number;
    priorAttempts: number;
  }): Promise<TransferSagaResult> {
    const now = this.nowSec();
    try {
      const outcome = await this.receiverCreditFn({
        transferId: params.transferId,
        toUserId: params.toUserId,
        toShardId: params.toShardId,
        amount: params.amount,
        now,
      });

      if (outcome.status === "applied" || outcome.status === "duplicate_applied") {
        await this.markCompleted(params.fromShardId, params.transferId, params.idempotencyKey, now);
        return {
          status: "ok",
          mode: "cross_shard",
          transferId: params.transferId,
          fromShardId: params.fromShardId,
          toShardId: params.toShardId,
          senderNewBalance: params.senderNewBalance,
        };
      }

      const reason = outcome.reason || "receiver_rejected";
      await this.pgRouter.pool.executeOnShard(params.fromShardId, (pool) =>
        pool.query(
          `UPDATE cross_shard_transfers
           SET state = 'COMPENSATING', last_error = $2, updated_at = $3
           WHERE transfer_id = $1 AND state = 'REMOTE_PENDING'`,
          [params.transferId, reason.slice(0, 500), now]
        )
      );
      await this.compensateSenderRefund(
        params.fromShardId,
        params.fromUserId,
        params.transferId,
        params.idempotencyKey,
        params.amount,
        reason,
        now
      );
      return {
        status: "rolled_back",
        transferId: params.transferId,
        fromShardId: params.fromShardId,
        toShardId: params.toShardId,
        reason,
      };
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      const nextAttempts = params.priorAttempts + 1;
      const nextState: SagaState =
        nextAttempts >= this.maxAttempts ? "FAILED_MANUAL" : "REMOTE_PENDING";
      const nextAttemptAt = now + backoffSeconds(nextAttempts);

      await this.pgRouter.pool.executeOnShard(params.fromShardId, (pool) =>
        pool.query(
          `UPDATE cross_shard_transfers
           SET state = $2, attempts = $3, next_attempt_at = $4, last_error = $5, updated_at = $6
           WHERE transfer_id = $1 AND state = 'REMOTE_PENDING'`,
          [params.transferId, nextState, nextAttempts, nextAttemptAt, message, now]
        )
      );

      return {
        status: "pending_retry",
        transferId: params.transferId,
        fromShardId: params.fromShardId,
        toShardId: params.toShardId,
        error: message,
      };
    }
  }

  private async markCompleted(
    fromShardId: number,
    transferId: string,
    idempotencyKey: string,
    now: number
  ): Promise<void> {
    await this.pgRouter.pool.withTransaction(fromShardId, async (client) => {
      await client.query(
        `UPDATE cross_shard_transfers
         SET state = 'COMPLETED', last_error = NULL, updated_at = $2, completed_at = $2
         WHERE transfer_id = $1 AND state IN ('REMOTE_PENDING', 'INITIATED')`,
        [transferId, now]
      );
      await client.query(
        "UPDATE idempotency_keys SET status = 'completed' WHERE key = $1",
        [idempotencyKey]
      );
    });
  }

  private async compensateSenderRefund(
    fromShardId: number,
    fromUserId: number,
    transferId: string,
    idempotencyKey: string,
    amount: number,
    reason: string,
    now: number
  ): Promise<boolean> {
    const refundKey = `saga_refund:${transferId}`;
    return this.pgRouter.pool.withTransaction(fromShardId, async (client) => {
      const stateRes = await client.query(
        "SELECT state FROM cross_shard_transfers WHERE transfer_id = $1 FOR UPDATE",
        [transferId]
      );
      if (stateRes.rows.length === 0) return false;
      const currentState = String(stateRes.rows[0].state);
      if (currentState !== "COMPENSATING" && currentState !== "REMOTE_PENDING") {
        return false;
      }

      const idem = await client.query(
        `INSERT INTO idempotency_keys (key, owner_user_id, operation, status, created_at)
         VALUES ($1, $2, 'transfer_money_refund', 'completed', $3)
         ON CONFLICT (key) DO NOTHING
         RETURNING key`,
        [refundKey, fromUserId, now]
      );
      if (idem.rows.length > 0) {
        const lockRes = await client.query(
          "SELECT balance FROM users WHERE user_id = $1 FOR UPDATE",
          [fromUserId]
        );
        const balBefore = Number(lockRes.rows[0]?.balance ?? 0);
        await client.query(
          "UPDATE users SET balance = balance + $1, updated_at = $2 WHERE user_id = $3",
          [amount, now, fromUserId]
        );
        await client.query(
          `INSERT INTO economy_transactions (origin_shard_id, user_id, tx_type, amount, balance_before, balance_after, reference_id, created_at)
           VALUES ($1, $2, 'transfer_refund', $3, $4, $5, $6, $7)`,
          [fromShardId, fromUserId, amount, balBefore, balBefore + amount, transferId, now]
        );
      }

      await client.query(
        `UPDATE cross_shard_transfers
         SET state = 'ROLLED_BACK', last_error = $2, updated_at = $3, completed_at = $3
         WHERE transfer_id = $1`,
        [transferId, reason.slice(0, 500), now]
      );
      await client.query(
        "UPDATE idempotency_keys SET status = 'rolled_back' WHERE key = $1",
        [idempotencyKey]
      );
      return true;
    });
  }

  public async reconcilePendingSagas(
    fromShardId: number,
    limit: number = 25
  ): Promise<{ scanned: number; completed: number; rolledBack: number; pendingRetry: number }> {
    const now = this.nowSec();
    const res = await this.pgRouter.pool.executeOnShard(fromShardId, (pool) =>
      pool.query(
        `SELECT transfer_id, idempotency_key, from_user_id, to_user_id, from_shard_id, to_shard_id,
                amount, state, attempts, last_error
         FROM cross_shard_transfers
         WHERE state IN ('REMOTE_PENDING', 'COMPENSATING')
           AND next_attempt_at <= $1
         ORDER BY next_attempt_at ASC
         LIMIT $2`,
        [now, Math.max(1, Math.min(limit, 100))]
      )
    );

    let completed = 0;
    let rolledBack = 0;
    let pendingRetry = 0;

    for (const row of res.rows) {
      const state = String(row.state);
      if (state === "COMPENSATING") {
        const didRollback = await this.compensateSenderRefund(
          Number(row.from_shard_id),
          Number(row.from_user_id),
          String(row.transfer_id),
          String(row.idempotency_key),
          Number(row.amount),
          String(row.last_error || "reconciled_compensation"),
          now
        );
        if (didRollback) rolledBack += 1;
        continue;
      }

      const outcome = await this.driveRemoteStep({
        transferId: String(row.transfer_id),
        idempotencyKey: String(row.idempotency_key),
        fromUserId: Number(row.from_user_id),
        toUserId: Number(row.to_user_id),
        fromShardId: Number(row.from_shard_id),
        toShardId: Number(row.to_shard_id),
        amount: Number(row.amount),
        senderNewBalance: 0,
        priorAttempts: Number(row.attempts ?? 0),
      });
      if (outcome.status === "ok") completed += 1;
      else if (outcome.status === "rolled_back") rolledBack += 1;
      else pendingRetry += 1;
    }

    return { scanned: res.rows.length, completed, rolledBack, pendingRetry };
  }
}
