import crypto from "crypto";
import {
  claimPendingOutboxEvents,
  markOutboxFailed,
  markOutboxProcessed,
  OutboxEventRecord,
} from "../database/outbox";
import {
  acquireWorkerLease,
  renewWorkerLease,
  releaseWorkerLease,
  signalWorkerWake,
  consumeWorkerWake,
} from "../database/cache";
import { logger } from "../observability/logger";

export type OutboxEventHandler = (event: OutboxEventRecord) => Promise<void>;

const OUTBOX_LEASE_KEY = "worker:outbox:lease";
const OUTBOX_WAKE_KEY = "worker:outbox:wake";
const INSTANCE_ID = `outbox_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;

const eventHandlers = new Map<string, OutboxEventHandler>();

let workerRunning = false;
let workerActive = false;
let localWakeRequested = false;
const IDLE_SLEEP_MS = 60_000;
const LOCAL_WAKE_TICK_MS = 500;
const LEASE_TTL_SEC = 60;

export function registerOutboxHandler(
  eventType: string,
  handler: OutboxEventHandler
): void {
  eventHandlers.set(eventType, handler);
}

export function clearOutboxHandlers(): void {
  eventHandlers.clear();
}

export async function wakeOutboxWorker(): Promise<void> {
  localWakeRequested = true;
  await signalWorkerWake(OUTBOX_WAKE_KEY);
}

export function stopOutboxWorker(): void {
  workerRunning = false;
}

export async function processOutboxBatch(
  batchSize: number = 20,
  maxAttempts: number = 5
): Promise<{ claimed: number; processed: number; failed: number }> {
  const events = await claimPendingOutboxEvents(batchSize);
  let processed = 0;
  let failed = 0;

  for (const event of events) {
    const handler = eventHandlers.get(event.event_type);
    if (!handler) {
      // Never silently discard unhandled events
      await markOutboxFailed(
        event.id,
        event.attempts,
        `No handler registered for event_type=${event.event_type}`,
        maxAttempts
      );
      failed += 1;
      logger.warn("outbox_unhandled_event", {
        eventId: event.id,
        eventType: event.event_type,
        attempts: event.attempts,
      });
      continue;
    }

    try {
      await handler(event);
      await markOutboxProcessed(event.id);
      processed += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await markOutboxFailed(event.id, event.attempts, message, maxAttempts);
      failed += 1;
      logger.warn("outbox_event_failed", {
        eventId: event.id,
        eventType: event.event_type,
        attempts: event.attempts,
        error: err,
      });
    }
  }

  return { claimed: events.length, processed, failed };
}

export function startOutboxWorker(): void {
  if (workerRunning) return;
  workerRunning = true;

  const loop = async () => {
    while (workerRunning) {
      if (!workerActive) {
        const hasLease = await acquireWorkerLease(OUTBOX_LEASE_KEY, INSTANCE_ID, LEASE_TTL_SEC);
        if (hasLease) {
          workerActive = true;
          try {
            let keepDraining = true;
            let firstBatch = true;
            while (keepDraining && workerRunning) {
              if (!firstBatch) {
                const renewed = await renewWorkerLease(OUTBOX_LEASE_KEY, INSTANCE_ID, LEASE_TTL_SEC);
                if (!renewed) {
                  logger.warn("outbox_worker_lease_lost", { instanceId: INSTANCE_ID });
                  keepDraining = false;
                  break;
                }
              }
              firstBatch = false;
              const { claimed } = await processOutboxBatch(20, 5);
              if (claimed === 0) {
                keepDraining = false;
              } else {
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
            }
          } catch (err) {
            logger.error("outbox_worker_batch_error", { error: err });
          } finally {
            workerActive = false;
            await releaseWorkerLease(OUTBOX_LEASE_KEY, INSTANCE_ID);
          }
        }
      }

      const ticks = Math.ceil(IDLE_SLEEP_MS / LOCAL_WAKE_TICK_MS);
      for (let i = 0; i < ticks; i++) {
        if (!workerRunning) break;
        if (localWakeRequested) {
          localWakeRequested = false;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, LOCAL_WAKE_TICK_MS));
      }
      if (workerRunning) {
        await consumeWorkerWake(OUTBOX_WAKE_KEY);
      }
    }
  };

  void loop();
}
