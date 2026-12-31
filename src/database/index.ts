import { RuntimeEnv } from "../types/environment";
import { initCoreDb, getCoreDb, withCoreTransaction, closeCoreDb } from "./clients/core-postgres";
import { initOpsDb, getOpsDb, withOpsTransaction, closeOpsDb } from "./clients/ops-postgres";
import { initRedis, getRedisClient, getRedisStatus, closeRedis } from "./clients/redis";
import {
  CircuitBreaker,
  CircuitOpenError,
  isReadOnlyOrIdempotentNetworkError,
  retrySafeOperation,
} from "../resilience/circuit-breaker";
import { logger } from "../observability/logger";

export { getCoreDb, withCoreTransaction, getOpsDb, withOpsTransaction, getRedisClient };

export const coreCircuit = new CircuitBreaker({
  name: "aloo_core",
  failureThreshold: 3,
  resetTimeoutMs: 10_000,
  maxHalfOpenProbes: 1,
});

export const opsCircuit = new CircuitBreaker({
  name: "aloo_ops",
  failureThreshold: 5,
  resetTimeoutMs: 10_000,
  maxHalfOpenProbes: 1,
});

let opsAvailable = false;

export function isOpsAvailable(): boolean {
  return opsAvailable;
}

export function getResilienceSnapshots(): Record<string, unknown> {
  return {
    aloo_core: coreCircuit.getSnapshot(),
    aloo_ops: opsCircuit.getSnapshot(),
  };
}

async function probePostgresWithCircuit(
  name: "aloo_core" | "aloo_ops",
  circuit: CircuitBreaker,
  queryFn: () => Promise<unknown>
): Promise<boolean> {
  if (!circuit.tryAcquireProbe()) {
    return false;
  }
  try {
    await retrySafeOperation(queryFn, {
      maxAttempts: 2,
      baseDelayMs: 100,
      maxDelayMs: 500,
      attemptTimeoutMs: 20_000,
      isSafeToRetry: isReadOnlyOrIdempotentNetworkError,
    });
    circuit.recordSuccess();
    return true;
  } catch (err) {
    if (!(err instanceof CircuitOpenError)) {
      circuit.recordFailure(err);
    }
    logger.warn("db_probe_failed", { db: name, error: err });
    return false;
  }
}

export async function initDatabases(env: RuntimeEnv): Promise<{
  coreConnected: boolean;
  opsConnected: boolean;
  degraded: boolean;
}> {
  const core = initCoreDb(env.CORE_DATABASE_URL);
  const coreOk = await probePostgresWithCircuit("aloo_core", coreCircuit, () =>
    core.query("SELECT 1")
  );
  if (!coreOk) {
    throw new Error("aloo_core database is unavailable or failed readiness probe.");
  }

  opsAvailable = false;
  if (env.OPS_DATABASE_URL) {
    try {
      const ops = initOpsDb(env.OPS_DATABASE_URL);
      opsAvailable = await probePostgresWithCircuit("aloo_ops", opsCircuit, () =>
        ops.query("SELECT 1")
      );
      if (!opsAvailable) {
        logger.warn("ops_db_degraded_on_startup", {
          reason: "aloo_ops unavailable; running in degraded mode with core economy active",
        });
      }
    } catch (err) {
      opsAvailable = false;
      logger.warn("ops_db_init_failed_degraded", { error: err });
    }
  } else {
    logger.warn("ops_db_unconfigured_degraded", {
      reason: "OPS_DATABASE_URL not set; ops features disabled",
    });
  }

  await initRedis(env.REDIS_URL);

  return {
    coreConnected: true,
    opsConnected: opsAvailable,
    degraded: !opsAvailable || getRedisStatus() !== "connected",
  };
}

export async function checkDatabaseHealth(): Promise<{
  core: boolean;
  ops: boolean;
  redis: "connected" | "disabled" | "disconnected";
}> {
  const coreOk = await probePostgresWithCircuit("aloo_core", coreCircuit, () =>
    getCoreDb().query("SELECT 1")
  );

  let opsOk = false;
  if (envHasOpsPool()) {
    opsOk = await probePostgresWithCircuit("aloo_ops", opsCircuit, () =>
      getOpsDb().query("SELECT 1")
    );
    opsAvailable = opsOk;
  } else {
    opsAvailable = false;
  }

  return {
    core: coreOk,
    ops: opsOk,
    redis: getRedisStatus(),
  };
}

function envHasOpsPool(): boolean {
  try {
    getOpsDb();
    return true;
  } catch {
    return false;
  }
}

export async function closeDatabases(): Promise<void> {
  await Promise.all([closeCoreDb(), closeOpsDb(), closeRedis()]);
  opsAvailable = false;
}
