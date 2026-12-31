import crypto from "crypto";
import { processBroadcastBatch } from "../features/broadcast/delivery-worker";
import {
  acquireWorkerLease,
  renewWorkerLease,
  releaseWorkerLease,
  signalWorkerWake,
  consumeWorkerWake,
} from "../database/cache";

const BROADCAST_LEASE_KEY = "worker:broadcast:lease";
const BROADCAST_WAKE_KEY = "worker:broadcast:wake";
const INSTANCE_ID = `worker_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;

let workerRunning = false;
let workerActive = false;
let localWakeRequested = false;
const IDLE_SLEEP_MS = 60_000;
const LOCAL_WAKE_TICK_MS = 500;
const LEASE_TTL_SEC = 60;

export async function wakeBroadcastWorker(): Promise<void> {
  localWakeRequested = true;
  await signalWorkerWake(BROADCAST_WAKE_KEY);
}

export function stopBroadcastWorker(): void {
  workerRunning = false;
}

export function startBroadcastWorker(botToken: string): void {
  if (workerRunning) return;
  workerRunning = true;

  const loop = async () => {
    while (workerRunning) {
      if (!workerActive) {
        const hasLease = await acquireWorkerLease(BROADCAST_LEASE_KEY, INSTANCE_ID, LEASE_TTL_SEC);
        if (hasLease) {
          workerActive = true;
          try {
            let keepDraining = true;
            let firstBatch = true;
            while (keepDraining && workerRunning) {
              if (!firstBatch) {
                const renewed = await renewWorkerLease(BROADCAST_LEASE_KEY, INSTANCE_ID, LEASE_TTL_SEC);
                if (!renewed) {
                  console.warn("Broadcast worker lease lost:", INSTANCE_ID);
                  keepDraining = false;
                  break;
                }
              }
              firstBatch = false;
              const { processed, remaining } = await processBroadcastBatch(botToken, 25);
              if (processed === 0 || remaining === 0) {
                keepDraining = false;
              } else {
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
            }
          } catch (err) {
            console.error("Broadcast worker batch error:", err);
          } finally {
            workerActive = false;
            await releaseWorkerLease(BROADCAST_LEASE_KEY, INSTANCE_ID);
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
        await consumeWorkerWake(BROADCAST_WAKE_KEY);
      }
    }
  };

  void loop();
}
