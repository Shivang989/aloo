import http from "http";
import { describe, it, expect, vi } from "vitest";
import {
  CircuitBreaker,
  CircuitOpenError,
  retrySafeOperation,
  isReadOnlyOrIdempotentNetworkError,
} from "../../src/resilience/circuit-breaker";
import { withMigrationAdvisoryLock } from "../../src/database/migration-lock";
import { logEvent } from "../../src/observability/logger";
import { startHealthServer } from "../../src/observability/health-server";

describe("Batch 1: Resilience, Locking & Observability", () => {
  it("limits concurrent HALF_OPEN probes and transitions cleanly", () => {
    let clock = 1000;
    const cb = new CircuitBreaker({
      name: "aloo_ops",
      failureThreshold: 2,
      resetTimeoutMs: 5000,
      maxHalfOpenProbes: 1,
      halfOpenSuccessThreshold: 1,
      now: () => clock,
    });

    expect(cb.tryAcquireProbe()).toBe(true);
    cb.recordFailure(new Error("boom 1"));
    expect(cb.getSnapshot().state).toBe("CLOSED");

    expect(cb.tryAcquireProbe()).toBe(true);
    cb.recordFailure(new Error("boom 2"));
    expect(cb.getSnapshot().state).toBe("OPEN");
    expect(cb.tryAcquireProbe()).toBe(false);

    clock += 5001;
    // Only 1 probe allowed in HALF_OPEN
    expect(cb.tryAcquireProbe()).toBe(true);
    expect(cb.tryAcquireProbe()).toBe(false);

    cb.recordSuccess();
    expect(cb.getSnapshot().state).toBe("CLOSED");
    expect(cb.getSnapshot().activeHalfOpenProbes).toBe(0);
  });

  it("retries only safe idempotent network errors with abort/timeout support", async () => {
    let attempts = 0;
    const ok = await retrySafeOperation(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          const err: any = new Error("socket reset");
          err.code = "ECONNRESET";
          throw err;
        }
        return "ok";
      },
      {
        maxAttempts: 3,
        baseDelayMs: 5,
        maxDelayMs: 25,
        attemptTimeoutMs: 500,
        isSafeToRetry: isReadOnlyOrIdempotentNetworkError,
      }
    );
    expect(ok).toBe("ok");
    expect(attempts).toBe(2);

    // Non-idempotent / quota error is never retried
    let nonRetryCalls = 0;
    await expect(
      retrySafeOperation(
        async () => {
          nonRetryCalls += 1;
          const err: any = new Error("quota exceeded");
          err.code = "53000";
          throw err;
        },
        {
          maxAttempts: 3,
          baseDelayMs: 5,
          isSafeToRetry: isReadOnlyOrIdempotentNetworkError,
        }
      )
    ).rejects.toThrow("quota exceeded");
    expect(nonRetryCalls).toBe(1);

    // AbortSignal cancels retry promptly
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await expect(
      retrySafeOperation(async () => "never", {
        maxAttempts: 3,
        signal: ac.signal,
        isSafeToRetry: () => true,
      })
    ).rejects.toThrow("cancelled");

    expect(new CircuitOpenError("x").name).toBe("CircuitOpenError");
  });

  it("acquires and releases migration advisory lock on dedicated connection", async () => {
    const queries: string[] = [];
    const client: any = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ acquired: true }] };
        return { rows: [] };
      }),
    };

    await expect(
      withMigrationAdvisoryLock(client, 98421001, async () => {
        throw new Error("step failed");
      })
    ).rejects.toThrow("step failed");

    expect(queries).toEqual([
      "BEGIN",
      "SELECT pg_try_advisory_xact_lock($1) AS acquired",
      "ROLLBACK",
    ]);
  });

  it("protects reserved log fields and redacts nested secrets and sensitive IDs", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    logEvent(
      "info",
      "auth_check",
      {
        event: "forged_event",
        level: "error",
        ts: "1999-01-01T00:00:00.000Z",
        nested: {
          api_key: "secret-api-key",
          dbUrl: "postgresql://user:pass123@db.example.com:5432/app",
          note: "sample 1234 5678 9012",
        },
      },
      "corr_100"
    );

    const parsed = JSON.parse(spy.mock.calls[0][0] as string);
    expect(parsed.event).toBe("auth_check");
    expect(parsed.level).toBe("info");
    expect(parsed.ts).not.toBe("1999-01-01T00:00:00.000Z");
    expect(parsed.correlationId).toBe("corr_100");
    expect(parsed.nested.api_key).toBe("[REDACTED]");
    expect(parsed.nested.dbUrl).toContain("[REDACTED]@");
    expect(parsed.nested.note).not.toContain("1234 5678 9012");
    spy.mockRestore();
  });

  it("serves /livez and degraded /readyz and closes cleanly", async () => {
    const port = 39182;
    const ctrl = startHealthServer(port, () => ({
      ok: true,
      mode: "degraded",
      bot: "Aloo",
      node: process.version,
      uptimeSec: 12,
      dependencies: {
        aloo_core: "connected",
        aloo_ops: "degraded",
        redis: "disconnected",
      },
      capabilities: {
        economyAndBattle: true,
        broadcasts: false,
        forceJoin: false,
        rateLimiter: "memory_fallback",
      },
      circuits: {},
    }));

    const getJson = (urlPath: string) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
            let raw = "";
            res.on("data", (chunk) => {
              raw += chunk;
            });
            res.on("end", () => {
              resolve({ status: res.statusCode || 500, body: JSON.parse(raw) });
            });
          })
          .on("error", reject);
      });

    const live = await getJson("/livez");
    expect(live.status).toBe(200);
    expect(live.body.alive).toBe(true);

    const ready = await getJson("/readyz");
    expect(ready.status).toBe(200);
    expect(ready.body.mode).toBe("degraded");
    expect(ready.body.capabilities.economyAndBattle).toBe(true);
    expect(ready.body.capabilities.broadcasts).toBe(false);

    await ctrl.close();
  });
});
