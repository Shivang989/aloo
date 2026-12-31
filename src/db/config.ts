import type { CassandraConfig, AstraAuthSource } from "./clients/cassandra-client";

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
    mode: "astra" | "cassandra" | "unconfigured";
    configured: boolean;
    contactPoints: string[];
    port: number;
    localDc: string;
    keyspace: string;
    scbSource: "path" | "base64" | "none";
    authSource: AstraAuthSource;
  };
  seaweedfs: {
    configured: boolean;
    enabled: boolean;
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

function resolveAstraAuthPresence(env: NodeJS.ProcessEnv): AstraAuthSource {
  if ((env.ASTRA_DB_TOKEN || "").trim()) return "astra_token";
  if ((env.ASTRA_DB_CLIENT_ID || "").trim() && (env.ASTRA_DB_CLIENT_SECRET || "").trim()) {
    return "astra_client_credentials";
  }
  if ((env.CASSANDRA_USERNAME || "").trim() && (env.CASSANDRA_PASSWORD || "").trim()) {
    return "plain_credentials";
  }
  return "none";
}

export function buildCassandraRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env
): CassandraConfig | null {
  const scbPath = (env.ASTRA_DB_SECURE_CONNECT_BUNDLE || "").trim();
  const scbBase64 = (env.ASTRA_DB_SECURE_CONNECT_BUNDLE_BASE64 || "").trim();
  const astraToken = (env.ASTRA_DB_TOKEN || "").trim();
  const astraClientId = (env.ASTRA_DB_CLIENT_ID || "").trim();
  const astraClientSecret = (env.ASTRA_DB_CLIENT_SECRET || "").trim();
  const astraKeyspace = (env.ASTRA_DB_KEYSPACE || "").trim();

  const hasAstraHints = Boolean(
    scbPath || scbBase64 || astraToken || astraClientId || astraClientSecret || astraKeyspace
  );

  if (hasAstraHints) {
    if (!scbPath && !scbBase64) return null;
    if (!astraToken && !(astraClientId && astraClientSecret)) return null;
    return {
      mode: "astra",
      keyspace: astraKeyspace || "aloo_db",
      secureConnectBundle: scbPath || undefined,
      secureConnectBundleBase64: scbBase64 || undefined,
      token: astraToken || undefined,
      clientId: astraClientId || undefined,
      clientSecret: astraClientSecret || undefined,
    };
  }

  const contactPoints = (env.CASSANDRA_CONTACT_POINTS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (contactPoints.length === 0) return null;

  return {
    mode: "cassandra",
    contactPoints,
    port: parsePositiveInt(env.CASSANDRA_PORT, 9042),
    localDc: (env.CASSANDRA_LOCAL_DC || "dc1").trim(),
    keyspace: (env.CASSANDRA_KEYSPACE || "aloo_parent").trim(),
    username: (env.CASSANDRA_USERNAME || "").trim() || undefined,
    password: (env.CASSANDRA_PASSWORD || "").trim() || undefined,
  };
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
  const scbPath = (env.ASTRA_DB_SECURE_CONNECT_BUNDLE || "").trim();
  const scbBase64 = (env.ASTRA_DB_SECURE_CONNECT_BUNDLE_BASE64 || "").trim();
  const scbSource: "path" | "base64" | "none" = scbPath
    ? "path"
    : scbBase64
      ? "base64"
      : "none";
  const authSource = resolveAstraAuthPresence(env);
  const astraKeyspace = (env.ASTRA_DB_KEYSPACE || "").trim();
  const hasAstraHints = Boolean(
    scbSource !== "none" ||
      astraKeyspace ||
      (env.ASTRA_DB_TOKEN || "").trim() ||
      (env.ASTRA_DB_CLIENT_ID || "").trim()
  );

  const cassMode: "astra" | "cassandra" | "unconfigured" = hasAstraHints
    ? "astra"
    : contactPoints.length > 0
      ? "cassandra"
      : "unconfigured";

  const cassConfigured =
    cassMode === "astra"
      ? scbSource !== "none" &&
        (authSource === "astra_token" || authSource === "astra_client_credentials")
      : cassMode === "cassandra";

  const s3Endpoint = (env.SEAWEEDFS_S3_ENDPOINT || "").trim();
  const filerUrl = (env.SEAWEEDFS_FILER_URL || "").trim();
  const bucket = (env.SEAWEEDFS_BUCKET || "aloo-objects").trim();
  const accessKeyId = (env.SEAWEEDFS_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (env.SEAWEEDFS_SECRET_ACCESS_KEY || "").trim();
  const parent2Configured = Boolean(s3Endpoint && accessKeyId && secretAccessKey);
  const parent2EnabledFlag = (env.PARENT2_ENABLED || "false").trim().toLowerCase() === "true";

  const archiveTok = (env.TELEGRAM_ARCHIVE_BOT_TOKEN || "").trim();
  const mainTok = (env.BOT_TOKEN || "").trim();
  const tokenSource: "archive_env" | "main_bot_env" | "none" = archiveTok
    ? "archive_env"
    : mainTok
      ? "main_bot_env"
      : "none";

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
      mode: cassMode,
      configured: cassConfigured,
      contactPoints,
      port: parsePositiveInt(env.CASSANDRA_PORT, 9042),
      localDc: (env.CASSANDRA_LOCAL_DC || "dc1").trim(),
      keyspace:
        cassMode === "astra"
          ? astraKeyspace || "aloo_db"
          : (env.CASSANDRA_KEYSPACE || "aloo_parent").trim(),
      scbSource,
      authSource,
    },
    seaweedfs: {
      configured: parent2Configured,
      enabled: parent2EnabledFlag && parent2Configured,
      s3Endpoint,
      filerUrl,
      bucket,
      accessKeyId,
      secretAccessKey,
    },
    telegramArchive: {
      enabled: (env.TELEGRAM_ARCHIVE_ENABLED || "false").trim().toLowerCase() === "true",
      chatId: (env.TELEGRAM_ARCHIVE_CHAT_ID || "").trim(),
      chatIdConfigured: Boolean((env.TELEGRAM_ARCHIVE_CHAT_ID || "").trim()),
      botTokenConfigured: tokenSource !== "none",
      tokenSource,
    },
  };
}

function extractEndpointIdentity(
  raw: string,
  allowedProtocols: string[]
): { ok: true; hostPort: string } | { ok: false; error: string } {
  // Handle multi-host MongoDB replica-set seed URIs (mongodb://h1:27017,h2:27017/db)
  const mongoSeedMatch = raw.match(/^(mongodb:)\/\/(?:[^@/?#]+@)?([^/?#]+)/i);
  if (mongoSeedMatch && mongoSeedMatch[2].includes(",")) {
    const protocol = mongoSeedMatch[1].toLowerCase();
    if (!allowedProtocols.includes(protocol)) {
      return { ok: false, error: `unsupported protocol "${protocol}"` };
    }
    const hosts = mongoSeedMatch[2]
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
      .sort();
    if (hosts.length === 0) {
      return { ok: false, error: "invalid URL format" };
    }
    return { ok: true, hostPort: hosts.join(",") };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "invalid URL format" };
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    return { ok: false, error: `unsupported protocol "${parsed.protocol}"` };
  }
  return {
    ok: true,
    hostPort: `${parsed.hostname}:${parsed.port || "default"}`,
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

    const parsed = extractEndpointIdentity(raw, allowedProtocols);
    if (!parsed.ok) {
      issues.push(`${label}[${i}]: ${parsed.error}`);
      continue;
    }

    if (requireIndependentHosts) {
      if (seenHosts.has(parsed.hostPort)) {
        issues.push(
          `${label}[${i}]: shares host:port "${parsed.hostPort}" with another shard (logical DB index/name is not an independent shard)`
        );
      }
      seenHosts.add(parsed.hostPort);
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

export function validateParentConfig(cfg: ArchitectureConfig): {
  cassandra: { active: boolean; mode: string; keyspace: string; reason: string };
  parent2: { active: boolean; configured: boolean; reason: string };
} {
  let cassReason = "ready";
  if (cfg.cassandra.mode === "unconfigured") {
    cassReason = "unconfigured";
  } else if (cfg.cassandra.mode === "astra" && !cfg.cassandra.configured) {
    cassReason =
      cfg.cassandra.scbSource === "none"
        ? "missing_secure_connect_bundle"
        : "missing_astra_credentials";
  }

  let parent2Reason = "ready";
  if (!cfg.seaweedfs.configured) {
    parent2Reason = "pending_credentials";
  } else if (!cfg.seaweedfs.enabled) {
    parent2Reason = "disabled_by_env";
  }

  return {
    cassandra: {
      active: cfg.cassandra.configured,
      mode: cfg.cassandra.mode,
      keyspace: cfg.cassandra.keyspace,
      reason: cassReason,
    },
    parent2: {
      active: cfg.seaweedfs.enabled,
      configured: cfg.seaweedfs.configured,
      reason: parent2Reason,
    },
  };
}
