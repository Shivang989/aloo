import dotenv from "dotenv";
import { loadRuntimeEnv, RuntimeEnv } from "./types/environment";
import {
  initDatabases,
  checkDatabaseHealth,
  closeDatabases,
  isOpsAvailable,
  getResilienceSnapshots,
} from "./database/index";
import { getRedisStatus } from "./database/clients/redis";
import { getRateLimiterMode } from "./database/cache";
import { callTelegram } from "./telegram/client";
import { TelegramUpdate } from "./telegram/types";
import { routeTelegramUpdate } from "./bot/update-router";
import { startBroadcastWorker, stopBroadcastWorker } from "./workers/broadcast-worker";
import { startOutboxWorker, stopOutboxWorker } from "./workers/outbox-worker";
import { startHealthServer, HealthReport } from "./observability/health-server";
import { renderPrometheusMetrics } from "./observability/metrics";
import { getOutboxStats } from "./database/outbox";
import { logger } from "./observability/logger";

dotenv.config();

let pollingActive = true;

async function buildHealthReport(): Promise<HealthReport> {
  const dbHealth = await checkDatabaseHealth();
  const coreOk = dbHealth.core;
  const opsOk = dbHealth.ops;
  const redisStatus = dbHealth.redis;
  const rateLimiter = getRateLimiterMode();

  const mode: HealthReport["mode"] = !coreOk
    ? "unavailable"
    : opsOk && redisStatus !== "disconnected"
      ? "healthy"
      : "degraded";

  return {
    ok: coreOk,
    mode,
    bot: "Aloo",
    node: process.version,
    uptimeSec: Math.floor(process.uptime()),
    dependencies: {
      aloo_core: coreOk ? "connected" : "unavailable",
      aloo_ops: opsOk ? "connected" : "degraded",
      redis: redisStatus,
    },
    capabilities: {
      economyAndBattle: coreOk,
      broadcasts: coreOk && opsOk,
      forceJoin: coreOk && opsOk,
      rateLimiter,
    },
    circuits: getResilienceSnapshots(),
  };
}

async function startTelegramPolling(env: RuntimeEnv): Promise<void> {
  await callTelegram(env.BOT_TOKEN, "deleteWebhook", { drop_pending_updates: false });
  logger.info("telegram_polling_started");

  let offset = 0;

  while (pollingActive) {
    try {
      const res = await callTelegram<TelegramUpdate[]>(env.BOT_TOKEN, "getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: [
          "message",
          "callback_query",
          "my_chat_member",
          "chat_member",
          "chat_join_request",
        ],
      });

      if (res.ok && Array.isArray(res.result)) {
        for (const update of res.result) {
          offset = Math.max(offset, update.update_id + 1);
          const corrId = `upd_${update.update_id}`;
          routeTelegramUpdate(update, env).catch((err) => {
            logger.error("update_routing_failed", { error: err }, corrId);
          });
        }
      } else if (!res.ok) {
        logger.error("telegram_get_updates_error", { description: res.description });
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } catch (err) {
      logger.error("telegram_polling_exception", { error: err });
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

async function main(): Promise<void> {
  const env = loadRuntimeEnv();
  const dbInit = await initDatabases(env);

  logger.info("databases_initialized", {
    aloo_core: dbInit.coreConnected ? "connected" : "unavailable",
    aloo_ops: dbInit.opsConnected ? "connected" : "degraded",
    redis: getRedisStatus(),
    degraded: dbInit.degraded,
  });

  const buildMetrics = async () => {
    let outbox;
    try {
      outbox = await getOutboxStats();
    } catch {
      outbox = undefined;
    }
    return renderPrometheusMetrics({
      circuits: getResilienceSnapshots() as Record<string, { state?: string; consecutiveFailures?: number }>,
      outbox,
    });
  };
  const healthCtrl = startHealthServer(env.HEALTH_PORT, buildHealthReport, buildMetrics);

  startOutboxWorker();

  if (isOpsAvailable() || Boolean((process.env.OPS_DATABASE_URL || "").trim())) {
    startBroadcastWorker(env.BOT_TOKEN);
  } else {
    logger.warn("broadcast_worker_deferred", {
      reason: "aloo_ops unavailable; skipping broadcast worker startup",
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutdown_started", { signal });
    pollingActive = false;
    stopOutboxWorker();
    stopBroadcastWorker();
    await healthCtrl.close();
    await closeDatabases();
    logger.info("shutdown_completed", { signal });
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await startTelegramPolling(env);
}

main().catch((err) => {
  logger.error("fatal_startup_failure", { error: err });
  process.exit(1);
});
