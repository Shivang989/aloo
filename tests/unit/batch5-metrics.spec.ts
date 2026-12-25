import http from "http";
import { describe, it, expect, beforeEach } from "vitest";
import {
  recordCommandMetric,
  recordCacheMetric,
  renderPrometheusMetrics,
  resetMetricsForTest,
} from "../../src/observability/metrics";
import { startHealthServer } from "../../src/observability/health-server";

describe("Batch 5: Prometheus Metrics & Load-Test Endpoint", () => {
  beforeEach(() => {
    resetMetricsForTest();
  });

  it("renders command counters, latency histograms, cache stats, circuits, and outbox gauges", () => {
    recordCommandMetric("/bal", 18, true);
    recordCommandMetric("/bal", 140, false);
    recordCacheMetric(true);
    recordCacheMetric(false);

    const out = renderPrometheusMetrics({
      circuits: { aloo_core: { state: "CLOSED", consecutiveFailures: 0 } },
      outbox: { pending: 3, failed: 1, dead_letter: 2 },
    });

    expect(out).toContain('aloo_command_total{command="/bal"} 2');
    expect(out).toContain('aloo_command_errors_total{command="/bal"} 1');
    expect(out).toContain('aloo_command_duration_ms_bucket{command="/bal",le="25"} 1');
    expect(out).toContain('aloo_command_duration_ms_bucket{command="/bal",le="250"} 2');
    expect(out).toContain('aloo_cache_requests_total{result="hit"} 1');
    expect(out).toContain('aloo_cache_requests_total{result="miss"} 1');
    expect(out).toContain('aloo_circuit_state{name="aloo_core"} 0');
    expect(out).toContain('aloo_outbox_events_count{status="dead_letter"} 2');
  });

  it("serves /metrics in Prometheus text format and closes cleanly", async () => {
    const port = 39185;
    recordCommandMetric("/top", 35, true);

    const ctrl = startHealthServer(
      port,
      () => ({
        ok: true,
        mode: "healthy",
        bot: "Aloo",
        node: process.version,
        uptimeSec: 5,
        dependencies: { aloo_core: "connected", aloo_ops: "connected", redis: "connected" },
        capabilities: {
          economyAndBattle: true,
          broadcasts: true,
          forceJoin: true,
          rateLimiter: "redis",
        },
        circuits: {},
      }),
      () => renderPrometheusMetrics()
    );

    const res = await new Promise<{ status: number; contentType: string; body: string }>(
      (resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/metrics`, (r) => {
            let raw = "";
            r.on("data", (chunk) => (raw += chunk));
            r.on("end", () =>
              resolve({
                status: r.statusCode || 500,
                contentType: String(r.headers["content-type"] || ""),
                body: raw,
              })
            );
          })
          .on("error", reject);
      }
    );

    expect(res.status).toBe(200);
    expect(res.contentType).toContain("text/plain");
    expect(res.body).toContain('aloo_command_total{command="/top"} 1');
    await ctrl.close();
  });
});
