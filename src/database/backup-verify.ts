import { Pool } from "pg";

export interface LedgerVerificationResult {
  ok: boolean;
  usersCount: number;
  txCount: number;
  negativeBalanceUsers: number;
  outboxDeadLetters: number;
  issues: string[];
}

export function evaluateLedgerInvariants(metrics: {
  usersCount: number;
  txCount: number;
  negativeBalanceUsers: number;
  outboxDeadLetters: number;
}): LedgerVerificationResult {
  const issues: string[] = [];

  if (metrics.usersCount < 0 || metrics.txCount < 0) {
    issues.push("Invalid negative row count returned during verification.");
  }
  if (metrics.negativeBalanceUsers > 0) {
    issues.push(
      `Found ${metrics.negativeBalanceUsers} user(s) with negative balance in restored DB.`
    );
  }

  return {
    ok: issues.length === 0,
    usersCount: metrics.usersCount,
    txCount: metrics.txCount,
    negativeBalanceUsers: metrics.negativeBalanceUsers,
    outboxDeadLetters: metrics.outboxDeadLetters,
    issues,
  };
}

export async function verifyRestoredCoreDatabase(
  connectionString: string
): Promise<LedgerVerificationResult> {
  const pool = new Pool({ connectionString, max: 2 });
  try {
    const usersRes = await pool.query("SELECT COUNT(*)::int AS cnt FROM users");
    const txRes = await pool.query("SELECT COUNT(*)::int AS cnt FROM economy_transactions");
    const negRes = await pool.query(
      "SELECT COUNT(*)::int AS cnt FROM users WHERE balance < 0"
    );

    let outboxDeadLetters = 0;
    try {
      const dlqRes = await pool.query(
        "SELECT COUNT(*)::int AS cnt FROM outbox_events WHERE status = 'dead_letter'"
      );
      outboxDeadLetters = Number(dlqRes.rows[0]?.cnt ?? 0);
    } catch {
      // outbox_events table may not exist in pre-0005 backups
      outboxDeadLetters = 0;
    }

    return evaluateLedgerInvariants({
      usersCount: Number(usersRes.rows[0]?.cnt ?? 0),
      txCount: Number(txRes.rows[0]?.cnt ?? 0),
      negativeBalanceUsers: Number(negRes.rows[0]?.cnt ?? 0),
      outboxDeadLetters,
    });
  } finally {
    await pool.end();
  }
}
