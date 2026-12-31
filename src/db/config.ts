export type RoutingMode =
  | "legacy"
  | "dual_read_compare"
  | "shadow_write_verify"
  | "sharded_rw";

export interface ShardFamilyConfig {
  shardCount: number;
  endpoints: string[];
}

export interface ArchitectureConfig {
  routingMode: RoutingMode;
  routingVersion: string;
  totalSlots: number;
  controlShardId: number;
  redis: ShardFamilyConfig;
  mongo: ShardFamilyConfig & { topology: "option_b_independent_rs" };
  postgres: ShardFamilyConfig;
  cassandra: {
    contactPoints: string[];
    port: number;
    localDc: string;
    keyspace: string;
  };
  seaweedfs: {
    s3Endpoint: string;
    filerUrl: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
  telegramArchive: {
    enabled: boolean;
    chatId: string;
    chatIdConfigured: boolean;
    botTokenConfigured: boolean;
    tokenSource: "archive_env" | "main_bot_env" | "none";
  };
}

const VALID_MODES = new Set<RoutingMode>([
  "legacy",
  "dual_read_compare",
  "shadow_write_verify",
  "sharded_rw",
]);

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid positive integer configuration value: "${raw}"`);
  }
  return n;
}

function readIndexedUrls(
  env: NodeJS.ProcessEnv,
  prefix: string,
  suffix: string,
  count: number
): string[] {
  const endpoints: string[] = [];
  for (let i = 0; i < count; i++) {
    const val = (env[`${prefix}_${i}_${suffix}`] || "").trim();
    if (val) {
      endpoints.push(val);
    }
  }
  return endpoints;
}

export function loadArchitectureConfig(
  env: NodeJS.ProcessEnv = process.env
): ArchitectureConfig {
  const rawMode = (env.ROUTING_MODE || "legacy").trim() as RoutingMode;
  if (!VALID_MODES.has(rawMode)) {
    throw new Error(
      `Invalid ROUTING_MODE="${rawMode}". Expected one of: ${Array.from(VALID_MODES).join(", ")}`
    );
  }

  const redisCount = parsePositiveInt(env.REDIS_SHARD_COUNT, 8);
  const mongoCount = parsePositiveInt(env.MONGO_SHARD_COUNT, 8);
  const pgCount = parsePositiveInt(env.PG_SHARD_COUNT, 8);
  const totalSlots = parsePositiveInt(env.TOTAL_SLOTS, 1024);
  const controlShardId = Number.parseInt((env.CONTROL_SHARD_ID || "0").trim(), 10);

  if (!Number.isInteger(controlShardId) || controlShardId < 0 || controlShardId >= pgCount) {
    throw new Error(
      `Invalid CONTROL_SHARD_ID="${controlShardId}" for PG_SHARD_COUNT=${pgCount}`
    );
  }

  const contactPoints = (env.CASSANDRA_CONTACT_POINTS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    routingMode: rawMode,
    routingVersion: (env.ROUTING_VERSION || "v1").trim(),
    totalSlots,
    controlShardId,
    redis: {
      shardCount: redisCount,
      endpoints: readIndexedUrls(env, "REDIS_SHARD", "URL", redisCount),
    },
    mongo: {
      topology: "option_b_independent_rs",
      shardCount: mongoCount,
      endpoints: readIndexedUrls(env, "MONGO_SHARD", "URI", mongoCount),
    },
    postgres: {
      shardCount: pgCount,
      endpoints: readIndexedUrls(env, "PG_SHARD", "URL", pgCount),
    },
    cassandra: {
      contactPoints,
      port: parsePositiveInt(env.CASSANDRA_PORT, 9042),
      localDc: (env.CASSANDRA_LOCAL_DC || "dc1").trim(),
      keyspace: (env.CASSANDRA_KEYSPACE || "aloo_parent").trim(),
    },
    seaweedfs: {
      s3Endpoint: (env.SEAWEEDFS_S3_ENDPOINT || "").trim(),
      filerUrl: (env.SEAWEEDFS_FILER_URL || "").trim(),
      bucket: (env.SEAWEEDFS_BUCKET || "aloo-objects").trim(),
      accessKeyId: (env.SEAWEEDFS_ACCESS_KEY_ID || "").trim(),
      secretAccessKey: (env.SEAWEEDFS_SECRET_ACCESS_KEY || "").trim(),
    },
    telegramArchive: (() => {
      const archiveTok = (env.TELEGRAM_ARCHIVE_BOT_TOKEN || "").trim();
      const mainTok = (env.BOT_TOKEN || "").trim();
      const tokenSource: "archive_env" | "main_bot_env" | "none" = archiveTok
        ? "archive_env"
        : mainTok
          ? "main_bot_env"
          : "none";
      return {
        enabled: (env.TELEGRAM_ARCHIVE_ENABLED || "false").trim().toLowerCase() === "true",
        chatId: (env.TELEGRAM_ARCHIVE_CHAT_ID || "").trim(),
        chatIdConfigured: Boolean((env.TELEGRAM_ARCHIVE_CHAT_ID || "").trim()),
        botTokenConfigured: tokenSource !== "none",
        tokenSource,
      };
    })(),
  };
}

function validateFamily(
  label: string,
  allowedProtocols: string[],
  cfg: ShardFamilyConfig,
  requireIndependentHosts: boolean
): string[] {
  const issues: string[] = [];
  if (cfg.endpoints.length !== cfg.shardCount) {
    issues.push(
      `${label}: expected ${cfg.shardCount} endpoints, found ${cfg.endpoints.length}`
    );
    return issues;
  }

  const seenHosts = new Set<string>();
  const seenFull = new Set<string>();

  for (let i = 0; i < cfg.endpoints.length; i++) {
    const raw = cfg.endpoints[i];
    if (seenFull.has(raw)) {
      issues.push(`${label}[${i}]: duplicate endpoint URI detected`);
      continue;
    }
    seenFull.add(raw);

    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      issues.push(`${label}[${i}]: invalid URL format`);
      continue;
    }

    if (!allowedProtocols.includes(parsed.protocol)) {
      issues.push(
        `${label}[${i}]: unsupported protocol "${parsed.protocol}"`
      );
    }

    if (requireIndependentHosts) {
      const hostPort = `${parsed.hostname}:${parsed.port || "default"}`;
      if (seenHosts.has(hostPort)) {
        issues.push(
          `${label}[${i}]: shares host:port "${hostPort}" with another shard (logical DB index/name is not an independent shard)`
        );
      }
      seenHosts.add(hostPort);
    }
  }
  return issues;
}

export function validateShardedConfig(
  cfg: ArchitectureConfig,
  options: { requireIndependentHosts?: boolean } = {}
): string[] {
  if (cfg.routingMode === "legacy") return [];
  const requireHosts = options.requireIndependentHosts ?? true;
  return [
    ...validateFamily("redis", ["redis:", "rediss:"], cfg.redis, requireHosts),
    ...validateFamily("mongo", ["mongodb:", "mongodb+srv:"], cfg.mongo, requireHosts),
    ...validateFamily("postgres", ["postgres:", "postgresql:"], cfg.postgres, requireHosts),
  ];
}
