const LATENCY_BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500];

interface CommandStats {
  count: number;
  errors: number;
  durationSumMs: number;
  buckets: number[];
}

const commandMetrics = new Map<string, CommandStats>();
let cacheHits = 0;
let cacheMisses = 0;

function sanitizeLabel(value: string): string {
  return value.replace(/[^a-zA-Z0-9_:/-]/g, "_").slice(0, 64) || "unknown";
}

function getOrCreateCommandStats(command: string): CommandStats {
  const key = sanitizeLabel(command);
  let stats = commandMetrics.get(key);
  if (!stats) {
    stats = {
      count: 0,
      errors: 0,
      durationSumMs: 0,
      buckets: new Array(LATENCY_BUCKETS_MS.length).fill(0),
    };
    commandMetrics.set(key, stats);
  }
  return stats;
}

export function recordCommandMetric(
  command: string,
  durationMs: number,
  ok: boolean
): void {
  const stats = getOrCreateCommandStats(command);
  const safeDuration = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  stats.count += 1;
  if (!ok) stats.errors += 1;
  stats.durationSumMs += safeDuration;

  for (let i = 0; i < LATENCY_BUCKETS_MS.length; i++) {
    if (safeDuration <= LATENCY_BUCKETS_MS[i]) {
      stats.buckets[i] += 1;
    }
  }
}

export function recordCacheMetric(hit: boolean): void {
  if (hit) {
    cacheHits += 1;
  } else {
    cacheMisses += 1;
  }
}

export function resetMetricsForTest(): void {
  commandMetrics.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

function circuitStateToNumber(state: unknown): number {
  if (state === "CLOSED") return 0;
  if (state === "HALF_OPEN") return 1;
  if (state === "OPEN") return 2;
  return -1;
}

export interface ExtraMetricsSnapshot {
  circuits?: Record<string, { state?: string; consecutiveFailures?: number }>;
  outbox?: {
    pending?: number;
    failed?: number;
    dead_letter?: number;
  };
}

export function renderPrometheusMetrics(extra: ExtraMetricsSnapshot = {}): string {
  const lines: string[] = [
    "# HELP aloo_uptime_seconds Process uptime in seconds.",
    "# TYPE aloo_uptime_seconds gauge",
    `aloo_uptime_seconds ${Math.floor(process.uptime())}`,
    "",
    "# HELP aloo_cache_requests_total Cache lookup outcomes.",
    "# TYPE aloo_cache_requests_total counter",
    `aloo_cache_requests_total{result="hit"} ${cacheHits}`,
    `aloo_cache_requests_total{result="miss"} ${cacheMisses}`,
    "",
    "# HELP aloo_command_total Total handled bot commands.",
    "# TYPE aloo_command_total counter",
    "# HELP aloo_command_errors_total Total failed bot commands.",
    "# TYPE aloo_command_errors_total counter",
    "# HELP aloo_command_duration_ms Command execution duration histogram in milliseconds.",
    "# TYPE aloo_command_duration_ms histogram",
  ];

  for (const [cmd, stats] of commandMetrics.entries()) {
    lines.push(`aloo_command_total{command="${cmd}"} ${stats.count}`);
    lines.push(`aloo_command_errors_total{command="${cmd}"} ${stats.errors}`);
    for (let i = 0; i < LATENCY_BUCKETS_MS.length; i++) {
      lines.push(
        `aloo_command_duration_ms_bucket{command="${cmd}",le="${LATENCY_BUCKETS_MS[i]}"} ${stats.buckets[i]}`
      );
    }
    lines.push(`aloo_command_duration_ms_bucket{command="${cmd}",le="+Inf"} ${stats.count}`);
    lines.push(`aloo_command_duration_ms_sum{command="${cmd}"} ${stats.durationSumMs.toFixed(2)}`);
    lines.push(`aloo_command_duration_ms_count{command="${cmd}"} ${stats.count}`);
  }

  if (extra.circuits) {
    lines.push(
      "",
      "# HELP aloo_circuit_state Circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN).",
      "# TYPE aloo_circuit_state gauge",
      "# HELP aloo_circuit_consecutive_failures Consecutive failures recorded by circuit breaker.",
      "# TYPE aloo_circuit_consecutive_failures gauge"
    );
    for (const [name, snap] of Object.entries(extra.circuits)) {
      const safeName = sanitizeLabel(name);
      lines.push(`aloo_circuit_state{name="${safeName}"} ${circuitStateToNumber(snap?.state)}`);
      lines.push(
        `aloo_circuit_consecutive_failures{name="${safeName}"} ${Number(snap?.consecutiveFailures ?? 0)}`
      );
    }
  }

  if (extra.outbox) {
    lines.push(
      "",
      "# HELP aloo_outbox_events_count Current outbox event count by status.",
      "# TYPE aloo_outbox_events_count gauge",
      `aloo_outbox_events_count{status="pending"} ${Number(extra.outbox.pending ?? 0)}`,
      `aloo_outbox_events_count{status="failed"} ${Number(extra.outbox.failed ?? 0)}`,
      `aloo_outbox_events_count{status="dead_letter"} ${Number(extra.outbox.dead_letter ?? 0)}`
    );
  }

  return `${lines.join("\n")}\n`;
}
