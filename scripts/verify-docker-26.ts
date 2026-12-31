import fs from "fs";
import path from "path";
import crypto from "crypto";
import dotenv from "dotenv";
import { Pool } from "pg";
import { MongoClient } from "mongodb";
import { S3Client, CreateBucketCommand } from "@aws-sdk/client-s3";
import { loadArchitectureConfig, validateShardedConfig } from "../src/db/config";
import { DatabaseManager } from "../src/db/manager";
import { buildShardPostgresPoolConfig } from "../src/db/clients/postgres-pool";
import type { MongoShardMetaDoc } from "../src/db/clients/mongo-pool";
import { CassandraParentClient, toDayBucket } from "../src/db/clients/cassandra-client";
import { SeaweedFsParentClient } from "../src/db/clients/seaweedfs-client";
import { userKey } from "../src/db/router/entity-keys";

function urlFingerprint(raw: string): string {
  const u = new URL(raw);
  return `${u.hostname.replace("-pooler.", ".")}:${u.port || "5432"}${u.pathname}`;
}

function loadLegacyFingerprints(): Set<string> {
  const set = new Set<string>();
  if (!fs.existsSync(".env")) return set;
  const parsed = dotenv.parse(fs.readFileSync(".env", "utf8"));
  for (const k of ["CORE_DATABASE_URL", "OPS_DATABASE_URL"]) {
    const raw = (parsed[k] || "").trim();
    if (raw) {
      try {
        set.add(urlFingerprint(raw));
      } catch {
        // Ignore unparseable legacy value
      }
    }
  }
  return set;
}

async function provisionShards(
  pgEndpoints: string[],
  mongoEndpoints: string[],
  routingVersion: string,
  totalSlots: number
): Promise<void> {
  const shardDir = path.resolve(process.cwd(), "migrations", "shard");
  const sqlFiles = fs
    .readdirSync(shardDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const now = Math.floor(Date.now() / 1000);

  for (let i = 0; i < pgEndpoints.length; i++) {
    const pool = new Pool(buildShardPostgresPoolConfig(pgEndpoints[i], 2));
    try {
      for (const file of sqlFiles) {
        await pool.query(fs.readFileSync(path.join(shardDir, file), "utf8"));
      }
      await pool.query(
        `INSERT INTO shard_meta (id, shard_id, family, routing_version, total_slots, created_at, updated_at)
         VALUES (1, $1, 'postgres', $2, $3, $4, $4)
         ON CONFLICT (id) DO NOTHING`,
        [i, routingVersion, totalSlots, now]
      );
    } finally {
      await pool.end().catch(() => undefined);
    }
  }

  for (let i = 0; i < mongoEndpoints.length; i++) {
    const client = new MongoClient(mongoEndpoints[i], {
      connectTimeoutMS: 5_000,
      serverSelectionTimeoutMS: 5_000,
    });
    try {
      await client.connect();
      await client
        .db()
        .collection<MongoShardMetaDoc>("shard_meta")
        .updateOne(
          { _id: "singleton" },
          {
            $setOnInsert: {
              shard_id: i,
              family: "mongo",
              routing_version: routingVersion,
            },
          },
          { upsert: true }
        );
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}

async function main(): Promise<void> {
  const doProvision = process.argv.includes("--provision");
  const doSmokeWrites = process.argv.includes("--smoke-writes");

  const envPath =
    process.env.DOTENV_PATH || (fs.existsSync(".env.docker") ? ".env.docker" : ".env");
  dotenv.config({ path: envPath });

  const cfg = loadArchitectureConfig({ ...process.env, ROUTING_MODE: "dual_read_compare" });
  const cfgIssues = validateShardedConfig(cfg, { requireIndependentHosts: true });
  if (cfgIssues.length > 0) {
    throw new Error(`Invalid 26-system configuration: ${cfgIssues.join("; ")}`);
  }

  // Hard safety guard: never provision or smoke-write into legacy production databases
  const legacyPrints = loadLegacyFingerprints();
  for (let i = 0; i < cfg.postgres.endpoints.length; i++) {
    if (legacyPrints.has(urlFingerprint(cfg.postgres.endpoints[i]))) {
      throw new Error(`Refusing run: PG_SHARD_${i}_URL matches legacy production DB in .env.`);
    }
  }

  if (doProvision) {
    console.log("[verify-26] Provisioning migrations/shard/ and shard_meta on PG & Mongo shards...");
    await provisionShards(
      cfg.postgres.endpoints,
      cfg.mongo.endpoints,
      cfg.routingVersion,
      cfg.totalSlots
    );
  }

  const mgr = new DatabaseManager(cfg, {
    requireIndependentHosts: true,
    verifyShardMeta: true,
  });
  let cass: CassandraParentClient | null = null;
  let seaweed: SeaweedFsParentClient | null = null;

  try {
    await mgr.init();
    console.log("[verify-26] Primary 24-shard init OK:", JSON.stringify({
      pg: mgr.postgres!.pool.shardCount,
      mongo: mgr.mongo!.pool.shardCount,
      redis: mgr.redis!.pool.shardCount,
    }));

    const pgPings = await mgr.postgres!.pool.pingAll();
    if (pgPings.some((ok) => !ok)) {
      throw new Error(`PostgreSQL shard ping failed: ${JSON.stringify(pgPings)}`);
    }

    for (let i = 0; i < cfg.mongo.shardCount; i++) {
      if (!(await mgr.mongo!.pool.pingShard(i))) {
        throw new Error(`MongoDB shard ${i} ping failed`);
      }
      if (doProvision) {
        await mgr.mongo!.pool.ensureIndexes(i);
      }
    }

    const redisPings = await Promise.all(
      Array.from({ length: cfg.redis.shardCount }, (_, i) => mgr.redis!.pool.pingShard(i))
    );
    if (redisPings.some((ok) => !ok)) {
      throw new Error(`Redis shard ping failed: ${JSON.stringify(redisPings)}`);
    }

    // Parent 1: Cassandra
    cass = new CassandraParentClient({
      contactPoints: cfg.cassandra.contactPoints,
      port: cfg.cassandra.port,
      localDc: cfg.cassandra.localDc,
      keyspace: cfg.cassandra.keyspace,
    });
    await cass.init();
    if (!(await cass.ping())) {
      throw new Error("Cassandra Parent ping failed");
    }

    // Parent 2: SeaweedFS (ensure bucket if --provision)
    if (doProvision) {
      const adminS3 = new S3Client({
        endpoint: cfg.seaweedfs.s3Endpoint,
        region: "us-east-1",
        forcePathStyle: true,
        credentials: {
          accessKeyId: cfg.seaweedfs.accessKeyId,
          secretAccessKey: cfg.seaweedfs.secretAccessKey,
        },
      });
      try {
        await adminS3.send(new CreateBucketCommand({ Bucket: cfg.seaweedfs.bucket }));
      } catch (err: any) {
        const code = err?.name || err?.Code || "";
        if (code !== "BucketAlreadyOwnedByYou" && code !== "BucketAlreadyExists") {
          throw err;
        }
      } finally {
        adminS3.destroy();
      }
    }
    seaweed = new SeaweedFsParentClient(cfg.seaweedfs);
    const filerOk = await seaweed.filerPing();
    if (!filerOk) {
      throw new Error("SeaweedFS Filer ping failed");
    }

    if (doSmokeWrites) {
      const tag = crypto.randomBytes(6).toString("hex");
      const testUserId = 900_000_000 + Math.floor(Math.random() * 100_000);
      const ownerShard = mgr.postgres!.routeKey(userKey(testUserId));
      const otherShard = (ownerShard + 1) % cfg.postgres.shardCount;

      // Parallel Redis smoke write/read/delete + ownership isolation
      const rKey = `aloo:smoke:${tag}`;
      await mgr.redis!.pool.runOnShard(ownerShard, (c) => (c as any).set(rKey, "1", "EX", 30));
      const rHit = await mgr.redis!.pool.runOnShard(ownerShard, (c) => (c as any).get(rKey));
      const rMiss = await mgr.redis!.pool.runOnShard(otherShard, (c) => (c as any).get(rKey));
      await mgr.redis!.pool.runOnShard(ownerShard, (c) => (c as any).del(rKey));
      if (rHit !== "1" || rMiss !== null) {
        throw new Error(`Redis shard isolation check failed: hit=${rHit} miss=${rMiss}`);
      }

      // MongoDB Option B smoke write/read/delete + ownership isolation
      await mgr.mongo!.pool.executeOnShard(ownerShard, (db) =>
        db.collection("user_documents").replaceOne(
          { user_id: testUserId },
          { user_id: testUserId, smoke_tag: tag },
          { upsert: true }
        )
      );
      const mHit = await mgr.mongo!.pool.executeOnShard(ownerShard, (db) =>
        db.collection("user_documents").findOne({ user_id: testUserId })
      );
      const mMiss = await mgr.mongo!.pool.executeOnShard(otherShard, (db) =>
        db.collection("user_documents").findOne({ user_id: testUserId })
      );
      await mgr.mongo!.pool.executeOnShard(ownerShard, (db) =>
        db.collection("user_documents").deleteOne({ user_id: testUserId })
      );
      if (!mHit || mMiss !== null) {
        throw new Error("MongoDB Option B shard isolation check failed");
      }

      // PostgreSQL smoke insert/select/delete + ownership isolation
      await mgr.postgres!.pool.executeOnShard(ownerShard, (p) =>
        p.query(
          "INSERT INTO users (user_id, first_name, balance) VALUES ($1, $2, 100)",
          [testUserId, `smoke_${tag}`]
        )
      );
      const pgHit = await mgr.postgres!.pool.executeOnShard(ownerShard, (p) =>
        p.query("SELECT user_id FROM users WHERE user_id = $1", [testUserId])
      );
      const pgMiss = await mgr.postgres!.pool.executeOnShard(otherShard, (p) =>
        p.query("SELECT user_id FROM users WHERE user_id = $1", [testUserId])
      );
      await mgr.postgres!.pool.executeOnShard(ownerShard, (p) =>
        p.query("DELETE FROM users WHERE user_id = $1", [testUserId])
      );
      if (pgHit.rows.length !== 1 || pgMiss.rows.length !== 0) {
        throw new Error("PostgreSQL shard isolation check failed");
      }

      // Cassandra Parent smoke event write/read
      const now = Math.floor(Date.now() / 1000);
      const eventDate = toDayBucket(now);
      await cass.insertAppEvent({
        eventDate,
        eventType: "docker_smoke",
        eventTs: now,
        eventId: tag,
        originShardId: ownerShard,
        entityType: "smoke",
        entityId: tag,
        payloadJson: JSON.stringify({ ok: true }),
      });
      const events = await cass.queryAppEvents(eventDate, "docker_smoke", 20);
      if (!events.some((e) => e.eventId === tag)) {
        throw new Error("Cassandra Parent smoke event read-back failed");
      }

      // SeaweedFS Parent S3 smoke upload/head/stream/delete
      const payload = Buffer.from(`aloo-smoke-${tag}`);
      const receipt = await seaweed.putObject({
        ownerType: "smoke",
        ownerId: tag,
        objectId: "probe",
        version: 1,
        body: payload,
        contentType: "text/plain",
      });
      const head = await seaweed.headObject(receipt.storageLocation);
      const streamRes = await seaweed.getObjectStream(receipt.storageLocation);
      const chunks: Buffer[] = [];
      for await (const c of streamRes.stream) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      await seaweed.deleteObject(receipt.storageLocation);
      if (!head.exists || !Buffer.concat(chunks).equals(payload)) {
        throw new Error("SeaweedFS S3 smoke roundtrip failed");
      }
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          provisioned: doProvision,
          smokeWrites: doSmokeWrites,
          primary: mgr.getHealthReport(),
          cassandra: cass.getHealthSnapshot(),
          seaweedfs: seaweed.getHealthSnapshot(),
        },
        null,
        2
      )
    );
  } finally {
    await mgr.close();
    if (cass) await cass.close();
    if (seaweed) seaweed.close();
  }
}

main().catch((err) => {
  console.error("[verify-26] FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
