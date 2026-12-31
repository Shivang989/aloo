export type LogLevel = "debug" | "info" | "warn" | "error";

const RESERVED_KEYS = new Set(["ts", "level", "event"]);
const SENSITIVE_KEY_PATTERNS = [
  /token/i,
  /password/i,
  /secret/i,
  /authorization/i,
  /database_url/i,
  /redis_url/i,
  /astra_db_token/i,
  /astra_db_client_secret/i,
  /astra_db_secure_connect_bundle_base64/i,
  /seaweedfs_secret_access_key/i,
  /pg_shard_\d+_url/i,
  /mongo_shard_\d+_uri/i,
  /redis_shard_\d+_url/i,
  /telegram_archive_bot_token/i,
  /telegram_archive_chat_id/i,
  /bot_token/i,
  /connectionstring/i,
  /api_key/i,
  /apikey/i,
  /aadhaar/i,
  /aadhar/i,
  /\brrn\b/i,
  /mynumber/i,
];

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((re) => re.test(key));
}

function redactString(input: string): string {
  return input
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s/]+(@)/gi, "$1[REDACTED]$2")
    .replace(/(rediss?:\/\/[^:\s/]*:)[^@\s/]+(@)/gi, "$1[REDACTED]$2")
    .replace(/(mongodb(?:\+srv)?:\/\/[^:\s/]*:)[^@\s/]+(@)/gi, "$1[REDACTED]$2")
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]*:)[^@\s/]+(@)/gi, "$1[REDACTED]$2")
    .replace(/AstraCS:[A-Za-z0-9._-]+/g, "AstraCS:[REDACTED]")
    .replace(/\/bot\d+:[A-Za-z0-9_-]+/gi, "/bot[REDACTED]")
    .replace(/https?:\/\/(?:t\.me|telegram\.me)\/(?:joinchat\/|\+)[A-Za-z0-9_-]+/gi, "[REDACTED_INVITE_LINK]")
    .replace(/(bot\d+:[A-Za-z0-9_-]{10,})/g, "[REDACTED_BOT_TOKEN]")
    .replace(/(\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b)/g, "[REDACTED_ID]")
    .replace(/(\b\d{6}-?[1-4]\d{6}\b)/g, "[REDACTED_ID]");
}

function redactValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 5 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value !== "object") return value;

  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (value instanceof Error) {
    const errObj: Record<string, unknown> = {
      name: value.name,
      message: redactString(value.message),
    };
    const code = (value as { code?: unknown }).code;
    if (code !== undefined) errObj.code = redactValue(code, depth + 1, seen);
    return errObj;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? "[REDACTED]" : redactValue(v, depth + 1, seen);
  }
  return out;
}

export function logEvent(
  level: LogLevel,
  event: string,
  meta: Record<string, unknown> = {},
  correlationId?: string
): void {
  const safeMeta = redactValue(meta) as Record<string, unknown>;
  const payload: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(safeMeta)) {
    if (!RESERVED_KEYS.has(k)) {
      payload[k] = v;
    }
  }
  if (correlationId) {
    payload.correlationId = redactString(correlationId);
  }

  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...payload,
  });

  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  debug: (event: string, meta?: Record<string, unknown>, correlationId?: string) =>
    logEvent("debug", event, meta, correlationId),
  info: (event: string, meta?: Record<string, unknown>, correlationId?: string) =>
    logEvent("info", event, meta, correlationId),
  warn: (event: string, meta?: Record<string, unknown>, correlationId?: string) =>
    logEvent("warn", event, meta, correlationId),
  error: (event: string, meta?: Record<string, unknown>, correlationId?: string) =>
    logEvent("error", event, meta, correlationId),
};
