import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi } from "vitest";
import {
  CassandraParentClient,
  resolveCassandraConnection,
  resolveCassandraAuth,
} from "../../src/db/clients/cassandra-client";
import {
  loadArchitectureConfig,
  validateShardedConfig,
  validateParentConfig,
  buildCassandraRuntimeConfig,
} from "../../src/db/config";
import { DatabaseManager } from "../../src/db/manager";

function makeFakeZipBuffer(): Buffer {
  // Minimal valid PK signature buffer >= 22 bytes for unit testing SCB checks
  const buf = Buffer.alloc(32, 0);
  buf[0] = 0x50;
  buf[1] = 0x4b;
  buf[2] = 0x03;
  buf[3] = 0x04;
  return buf;
}

describe("Astra DB Integration, 8-Shard URI Validation & Parent 2 Inactive Gate", () => {
  it("supports Astra token and client_id/client_secret auth without leaking secrets", () => {
    const fakeTok = ["AstraCS", "UnitTestTokenPayload00001"].join(":");
    expect(resolveCassandraAuth({ keyspace: "aloo_db", token: fakeTok }).authSource).toBe(
      "astra_token"
    );
    expect(
      resolveCassandraAuth({
        keyspace: "aloo_db",
        clientId: "cid",
        clientSecret: "csec",
      })
    ).toEqual({
      username: "cid",
      password: "csec",
      authSource: "astra_client_credentials",
    });

    expect(() =>
      resolveCassandraConnection({
        mode: "astra",
        keyspace: "aloo_db",
        secureConnectBundle: "/tmp/does-not-exist.zip",
      })
    ).toThrow(/ASTRA_DB_TOKEN/);
  });

  it("materializes base64 SCB with mode 0600, connects to aloo_db, lists tables, and cleans temp dir on close", async () => {
    const fakeTok = ["AstraCS", "UnitTestTokenSecret99999"].join(":");
    const b64 = makeFakeZipBuffer().toString("base64");
    let capturedPath = "";
    let capturedMode = 0;

    const client = new CassandraParentClient(
      {
        mode: "astra",
        keyspace: "aloo_db",
        secureConnectBundleBase64: b64,
        token: fakeTok,
      },
      (_cfg, resolved) => {
        expect(resolved.mode).toBe("astra");
        expect(resolved.keyspace).toBe("aloo_db");
        expect(resolved.authUsername).toBe("token");
        expect(resolved.authPassword).toBe(fakeTok);
        capturedPath = resolved.secureConnectBundlePath || "";
        capturedMode = fs.statSync(capturedPath).mode & 0o777;
        return {
          connect: vi.fn(async () => undefined),
          execute: vi.fn(async (sql: string) => {
            if (sql.includes("system_schema.tables")) {
              return { rows: [{ table_name: "economy_tx_by_user_month" }, { table_name: "app_events_by_day_type" }] };
            }
            return { rows: [{ key: "local" }] };
          }),
          shutdown: vi.fn(async () => undefined),
        };
      }
    );

    await client.init();
    expect(fs.existsSync(capturedPath)).toBe(true);
    expect(capturedMode).toBe(0o600);
    expect(await client.listKeyspaceTables()).toEqual([
      "app_events_by_day_type",
      "economy_tx_by_user_month",
    ]);

    const snapJson = JSON.stringify(client.getHealthSnapshot());
    expect(snapJson).toContain('"mode":"astra"');
    expect(snapJson).toContain('"keyspace":"aloo_db"');
    expect(snapJson).not.toContain(fakeTok);
    expect(snapJson).not.toContain(b64);

    await client.close();
    expect(fs.existsSync(capturedPath)).toBe(false);
  });

  it("validates SCB file path mode, rejects non-zip base64, and scrubs secrets from init errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aloo-test-scb-"));
    const scbFile = path.join(tmpDir, "secure-connect-aloodb.zip");
    fs.writeFileSync(scbFile, makeFakeZipBuffer(), { mode: 0o600 });
    const fakeTok = ["AstraCS", "LeakedInitErrorToken777"].join(":");

    try {
      const resolved = resolveCassandraConnection({
        mode: "astra",
        keyspace: "aloo_db",
        secureConnectBundle: scbFile,
        token: fakeTok,
      });
      expect(resolved.secureConnectBundlePath).toBe(scbFile);
      expect(resolved.materializedTempDir).toBeUndefined();

      expect(() =>
        new CassandraParentClient({
          mode: "astra",
          keyspace: "aloo_db",
          secureConnectBundleBase64: Buffer.from("not-a-zip-file-at-all-12345").toString("base64"),
          token: fakeTok,
        })
      ).not.toThrow();

      const badZip = new CassandraParentClient({
        mode: "astra",
        keyspace: "aloo_db",
        secureConnectBundleBase64: Buffer.from("not-a-zip-file-at-all-12345").toString("base64"),
        token: fakeTok,
      });
      await expect(badZip.init()).rejects.toThrow(/valid zip archive/);

      const failing = new CassandraParentClient(
        {
          mode: "astra",
          keyspace: "aloo_db",
          secureConnectBundle: scbFile,
          token: fakeTok,
        },
        () => ({
          connect: vi.fn(async () => {
            throw new Error(`Auth failed for ${fakeTok}`);
          }),
          execute: vi.fn(async () => ({ rows: [] })),
          shutdown: vi.fn(async () => undefined),
        })
      );
      await expect(failing.init()).rejects.toSatisfy((err: Error) => {
        return err.message.includes("[REDACTED]") && !err.message.includes(fakeTok) && !err.message.includes("LeakedInitErrorToken777");
      });
      // User-provided SCB path must never be deleted on failure/close
      expect(fs.existsSync(scbFile)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates 8 multi-host MongoDB RS / SRV URIs and keeps Parent 2 inactive until enabled with creds", async () => {
    const fakeTok = ["AstraCS", "ConfigPresenceOnly5555"].join(":");
    const env: NodeJS.ProcessEnv = {
      ROUTING_MODE: "dual_read_compare",
      ASTRA_DB_KEYSPACE: "aloo_db",
      ASTRA_DB_SECURE_CONNECT_BUNDLE_BASE64: makeFakeZipBuffer().toString("base64"),
      ASTRA_DB_TOKEN: fakeTok,
      PARENT2_ENABLED: "false",
    };
    for (let i = 0; i < 8; i++) {
      env[`PG_SHARD_${i}_URL`] = `postgresql://u:p@pg-${i}.db.example:5432/aloo_shard_${i}?sslmode=verify-full`;
      env[`REDIS_SHARD_${i}_URL`] = `rediss://default:p@redis-${i}.example:6379`;
      env[`MONGO_SHARD_${i}_URI`] =
        i % 2 === 0
          ? `mongodb://u:p@m${i}a.example:27017,m${i}b.example:27017/aloo_shard_${i}?replicaSet=rs${i}`
          : `mongodb+srv://u:p@cluster${i}.example.mongodb.net/aloo_shard_${i}`;
    }

    const cfg = loadArchitectureConfig(env);
    expect(validateShardedConfig(cfg)).toEqual([]);
    expect(cfg.cassandra.mode).toBe("astra");
    expect(cfg.cassandra.configured).toBe(true);
    expect(cfg.cassandra.keyspace).toBe("aloo_db");
    expect(JSON.stringify(cfg)).not.toContain(fakeTok);
    expect(buildCassandraRuntimeConfig(env)?.token).toBe(fakeTok);

    const parentStatus = validateParentConfig(cfg);
    expect(parentStatus.cassandra).toMatchObject({ active: true, mode: "astra", keyspace: "aloo_db" });
    expect(parentStatus.parent2).toEqual({
      active: false,
      configured: false,
      reason: "pending_credentials",
    });

    const mgr = new DatabaseManager(
      loadArchitectureConfig({ ...env, ROUTING_MODE: "legacy" }),
      {
        initParentsInLegacy: true,
        cassandraConfig: buildCassandraRuntimeConfig(env),
        cassandraClientFactory: () => ({
          connect: vi.fn(async () => undefined),
          execute: vi.fn(async () => ({ rows: [{ key: "local" }] })),
          shutdown: vi.fn(async () => undefined),
        }),
      }
    );
    await mgr.init();
    expect(mgr.cassandra?.getHealthSnapshot().state).toBe("connected");
    expect(mgr.seaweedfs).toBeNull();
    expect(mgr.parentRouter?.getCapabilities()).toEqual({ cassandra: true, seaweedfs: false });
    await mgr.close();
  });
});
