import type { PoolClient } from "pg";

export const CORE_MIGRATION_LOCK_ID = 98421001;
export const OPS_MIGRATION_LOCK_ID = 98421002;

/**
 * Acquires a transaction-scoped PostgreSQL advisory lock so locking works
 * reliably on both direct connections and transaction poolers (e.g. PgBouncer).
 */
export async function withMigrationAdvisoryLock<T>(
  client: PoolClient,
  lockId: number,
  fn: () => Promise<T>
): Promise<T> {
  await client.query("BEGIN");
  try {
    const lockRes = await client.query(
      "SELECT pg_try_advisory_xact_lock($1) AS acquired",
      [lockId]
    );
    const acquired = Boolean(lockRes.rows[0]?.acquired);
    if (!acquired) {
      await client.query("ROLLBACK");
      throw new Error(`Migration lock ${lockId} is currently held by another process.`);
    }

    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback error if connection dropped
    }
    throw err;
  }
}
