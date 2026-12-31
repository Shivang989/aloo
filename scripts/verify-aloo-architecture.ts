import fs from "fs";
import dotenv from "dotenv";
import { Pool } from "pg";
import { MongoClient } from "mongodb";
import Redis from "ioredis";
import {
  loadArchitectureConfig,
  validateShardedConfig,
  validateParentConfig,
  buildCassandraRuntimeConfig,
} from "../src/db/config";
import { buildShardPostgresPoolConfig } from "../src/db/clients/postgres-pool";
import { CassandraParentClient } from "../src/db/clients/cassandra-client";
import { SeaweedFsParentClient } from "../src/db/clients/seaweedfs-client";

function sanitizeErr(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return msg
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]*:)[^@\s/]+(@)/gi, "$1[REDACTED]$2")
    .replace(/(mongodb(?:\+srv)?:\/\/[^:\s/]*:)[^@\s/]+(@)/gi, "$1[REDACTED]$2")
    .replace(/(rediss?:\/\/[^:\s/]*:)[^@\s/]+(@)/gi, "$1[REDACTED]$2")
    .replace(/AstraCS:[A-Za-z0-9._-]+/g, "AstraCS:[REDACTED]")
    .slice(0, 180);
}

interface ProbeEntry {
  target: string;
  status: "ok" | "failed" | "skipped_unconfigured";
  detail?: string;
}

async function main(): Promise<void> {
  const envPath = process.env.DOTENV_PATH || (fs.existsSync(".env") ? ".env" : "");
  if (envPath) {
    dotenv.config({ path: envPath });
  }

  const cfg = loadArchitectureConfig(process.env);
  const parentValidation = validateParentConfig(cfg);
  const shardedValidationIssues = validateShardedConfig({
    ...cfg,
    routingMode: "dual_read_compare",
  });

  const pgResults: ProbeEntry[] = [];
  for (let i = 0; i < cfg.postgres.shardCount; i++) {
    const uri = (process.env[`PG_SHARD_${i}_URL`] || "").trim();
    if (!uri) {
      pgResults.push({ target: `pg_shard_${i}`, status: "skipped_unconfigured" });
      continue;
    }
    const pool = new Pool(buildShardPostgresPoolConfig(uri, 1));
    try {
      await pool.query("SELECT 1");
      pgResults.push({ target: `pg_shard_${i}`, status: "ok" });
    } catch (err) {
      pgResults.push({ target: `pg_shard_${i}`, status: "failed", detail: sanitizeErr(err) });
    } finally {
      await pool.end().catch(() => undefined);
    }
  }

  const mongoResults: ProbeEntry[] = [];
  for (let i = 0; i < cfg.mongo.shardCount; i++) {
    const uri = (process.env[`MONGO_SHARD_${i}_URI`] || "").trim();
    if (!uri) {
      mongoResults.push({ target: `mongo_shard_${i}`, status: "skipped_unconfigured" });
      continue;
    }
    const client = new MongoClient(uri, {
      connectTimeoutMS: 6_000,
      serverSelectionTimeoutMS: 6_000,
      maxPoolSize: 1,
    });
    try {
      await client.connect();
      await client.db().command({ ping: 1 });
      mongoResults.push({ target: `mongo_shard_${i}`, status: "ok" });
    } catch (err) {
      mongoResults.push({ target: `mongo_shard_${i}`, status: "failed", detail: sanitizeErr(err) });
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  const redisResults: ProbeEntry[] = [];
  for (let i = 0; i < cfg.redis.shardCount; i++) {
    const uri = (process.env[`REDIS_SHARD_${i}_URL`] || "").trim();
    if (!uri) {
      redisResults.push({ target: `redis_shard_${i}`, status: "skipped_unconfigured" });
      continue;
    }
    const isTls = uri.startsWith("rediss://") || uri.includes("upstash.io");
    const normalized =
      uri.includes("upstash.io") && uri.startsWith("redis://")
        ? uri.replace(/^redis:\/\//i, "rediss://")
        : uri;
    let firstErr: string | null = null;
    const client = new Redis(normalized, {
      maxRetriesPerRequest: 0,
      connectTimeout: 5_000,
      lazyConnect: true,
      tls: isTls ? { rejectUnauthorized: false } : undefined,
      retryStrategy: () => null,
    });
    client.on("error", (err) => {
      if (!firstErr) firstErr = sanitizeErr(err);
    });
    try {
      await client.connect();
      const pong = await client.ping();
      redisResults.push({ target: `redis_shard_${i}`, status: pong === "PONG" ? "ok" : "failed", detail: pong });
    } catch (err) {
      redisResults.push({
        target: `redis_shard_${i}`,
        status: "failed",
        detail: firstErr || sanitizeErr(err),
      });
    } finally {
      client.disconnect();
    }
  }

  let cassResult: ProbeEntry & { tables?: string[]; mode?: string; keyspace?: string };
  const cassCfg = buildCassandraRuntimeConfig(process.env);
  if (!cassCfg) {
    cassResult = {
      target: "parent1_astra_cassandra",
      status: "skipped_unconfigured",
      detail: parentValidation.cassandra.reason,
      mode: cfg.cassandra.mode,
      keyspace: cfg.cassandra.keyspace,
    };
  } else {
    const cass = new CassandraParentClient(cassCfg);
    try {
      await cass.init();
      const tables = await cass.listKeyspaceTables();
      cassResult = {
        target: "parent1_astra_cassandra",
        status: "ok",
        mode: cassCfg.mode,
        keyspace: cassCfg.keyspace,
        tables,
      };
    } catch (err) {
      cassResult = {
        target: "parent1_astra_cassandra",
        status: "failed",
        mode: cassCfg.mode,
        keyspace: cassCfg.keyspace,
        detail: sanitizeErr(err),
      };
    } finally {
      await cass.close().catch(() => undefined);
    }
  }

  let parent2Result: ProbeEntry;
  if (!cfg.seaweedfs.enabled) {
    parent2Result = {
      target: "parent2_seaweedfs",
      status: "skipped_unconfigured",
      detail: parentValidation.parent2.reason,
    };
  } else {
    const sw = new SeaweedFsParentClient(cfg.seaweedfs);
    try {
      const ok = await sw.filerPing();
      parent2Result = {
        target: "parent2_seaweedfs",
        status: ok ? "ok" : "failed",
        detail: ok ? "filer_reachable" : "filer_unreachable",
      };
    } catch (err) {
      parent2Result = { target: "parent2_seaweedfs", status: "failed", detail: sanitizeErr(err) };
    } finally {
      sw.close();
    }
  }

  const allEntries = [...pgResults, ...mongoResults, ...redisResults, cassResult, parent2Result];
  const failures = allEntries.filter((e) => e.status === "failed");
  const report = {
    routingMode: cfg.routingMode,
    routingVersion: cfg.routingVersion,
    shardedValidationIssues,
    parents: parentValidation,
    telegramComponent: "excluded_separate",
    postgres: pgResults,
    mongo: mongoResults,
    redis: redisResults,
    parent1: cassResult,
    parent2: parent2Result,
    summary: {
      ok: allEntries.filter((e) => e.status === "ok").length,
      failed: failures.length,
      skipped_unconfigured: allEntries.filter((e) => e.status === "skipped_unconfigured").length,
    },
  };
  console.log(JSON.stringify(report, null, 2));
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("verify-aloo-architecture failed:", sanitizeErr(err));
  process.exit(1);
});
