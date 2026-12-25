import http from "http";
import { logger } from "./logger";

export type DependencyHealthState = "connected" | "degraded" | "unavailable" | "disabled" | "disconnected";

export interface HealthReport {
  ok: boolean;
  mode: "healthy" | "degraded" | "unavailable";
  bot: string;
  node: string;
  uptimeSec: number;
  dependencies: {
    aloo_core: DependencyHealthState;
    aloo_ops: DependencyHealthState;
    redis: DependencyHealthState;
  };
  capabilities: {
    economyAndBattle: boolean;
    broadcasts: boolean;
    forceJoin: boolean;
    rateLimiter: "redis" | "memory_fallback";
  };
  circuits: Record<string, unknown>;
}

export interface HealthServerController {
  server: http.Server;
  close: () => Promise<void>;
}

export function startHealthServer(
  port: number,
  getReport: () => Promise<HealthReport> | HealthReport,
  getMetrics?: () => Promise<string> | string
): HealthServerController {
  const server = http.createServer(async (req, res) => {
    const pathname = (req.url || "/").split("?")[0];

    if (pathname === "/livez") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          alive: true,
          bot: "Aloo",
          uptimeSec: Math.floor(process.uptime()),
        })
      );
      return;
    }

    if (pathname === "/metrics" && getMetrics) {
      try {
        const body = await getMetrics();
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
        res.end(body);
      } catch (err) {
        logger.error("metrics_render_failed", { error: err });
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("# metrics unavailable\n");
      }
      return;
    }

    if (pathname === "/readyz" || pathname === "/health" || pathname === "/") {
      try {
        const report = await getReport();
        const statusCode = report.dependencies.aloo_core === "connected" ? 200 : 503;
        res.writeHead(statusCode, { "Content-Type": "application/json" });
        res.end(JSON.stringify(report));
      } catch (err) {
        logger.error("health_report_failed", { error: err });
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, mode: "unavailable" }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not Found" }));
  });

  server.on("error", (err) => {
    logger.error("health_server_error", { port, error: err });
  });

  server.listen(port, "127.0.0.1", () => {
    logger.info("health_server_listening", { host: "127.0.0.1", port });
  });

  const close = () =>
    new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });

  return { server, close };
}
