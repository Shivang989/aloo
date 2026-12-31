import {
  ArchitectureConfig,
  RoutingMode,
  validateShardedConfig,
} from "./config";
import { ShardRouter } from "./router/hash-ring";
import {
  PostgresShardPool,
  PgPoolFactory,
  ShardHealthSnapshot,
} from "./clients/postgres-pool";
import { RedisShardPool, RedisClientFactory } from "./clients/redis-pool";
import { MongoShardPool, MongoClientFactory } from "./clients/mongo-pool";
import {
  CassandraParentClient,
  CassandraConfig,
  CassandraClientFactory,
} from "./clients/cassandra-client";
import { SeaweedFsParentClient } from "./clients/seaweedfs-client";
import { PostgresShardRouter } from "./router/postgres-router";
import { RedisShardRouter } from "./router/redis-router";
import { MongoShardRouter } from "./router/mongo-router";
import { ParentRouter } from "./router/parent-router";
import { logger } from "../observability/logger";

export interface DatabaseManagerOptions {
  requireIndependentHosts?: boolean;
  verifyShardMeta?: boolean;
  pgPoolFactory?: PgPoolFactory;
  redisClientFactory?: RedisClientFactory;
  mongoClientFactory?: MongoClientFactory;
  cassandraConfig?: CassandraConfig | null;
  cassandraClientFactory?: CassandraClientFactory;
  seaweedClient?: SeaweedFsParentClient | null;
  initParentsInLegacy?: boolean;
}

export interface DatabaseManagerHealthReport {
  mode: RoutingMode;
  routingVersion: string;
  initialized: boolean;
  postgres: { shardCount: number; shards: ShardHealthSnapshot[] };
  mongo: { topology: string; shardCount: number; shards: ShardHealthSnapshot[] };
  redis: { shardCount: number; shards: ShardHealthSnapshot[] };
  parents: {
    cassandra: ReturnType<CassandraParentClient["getHealthSnapshot"]> | {
      mode: string;
      state: "unconfigured";
      keyspace: string;
    };
    seaweedfs: ReturnType<SeaweedFsParentClient["getHealthSnapshot"]> | {
      state: "inactive";
      configured: boolean;
    };
  };
}

export class DatabaseManager {
  public readonly config: ArchitectureConfig;
  private readonly options: DatabaseManagerOptions;
  private initialized = false;

  public postgres: PostgresShardRouter | null = null;
  public mongo: MongoShardRouter | null = null;
  public redis: RedisShardRouter | null = null;
  public cassandra: CassandraParentClient | null = null;
  public seaweedfs: SeaweedFsParentClient | null = null;
  public parentRouter: ParentRouter | null = null;

  constructor(config: ArchitectureConfig, options: DatabaseManagerOptions = {}) {
    this.config = config;
    this.options = options;
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  private async initParents(): Promise<void> {
    if (this.options.cassandraConfig) {
      const cass = new CassandraParentClient(
        this.options.cassandraConfig,
        this.options.cassandraClientFactory
      );
      try {
        await cass.init();
        this.cassandra = cass;
      } catch (err) {
        logger.warn("db_manager_parent_cassandra_degraded", {
          mode: this.config.cassandra.mode,
          error: err,
        });
        await cass.close().catch(() => undefined);
      }
    }

    if (this.config.seaweedfs.enabled) {
      this.seaweedfs =
        this.options.seaweedClient ??
        new SeaweedFsParentClient({
          s3Endpoint: this.config.seaweedfs.s3Endpoint,
          filerUrl: this.config.seaweedfs.filerUrl,
          bucket: this.config.seaweedfs.bucket,
          accessKeyId: this.config.seaweedfs.accessKeyId,
          secretAccessKey: this.config.seaweedfs.secretAccessKey,
        });
    } else {
      this.seaweedfs = null;
    }

    if (this.cassandra || this.seaweedfs) {
      this.parentRouter = new ParentRouter({
        cassandra: this.cassandra,
        seaweed: this.seaweedfs,
      });
    }
  }

  public async init(): Promise<{ mode: RoutingMode; initialized: boolean }> {
    if (this.config.routingMode === "legacy") {
      if (this.options.initParentsInLegacy) {
        await this.initParents();
      }
      logger.info("db_manager_legacy_mode", {
        routingVersion: this.config.routingVersion,
      });
      return { mode: "legacy", initialized: false };
    }

    const issues = validateShardedConfig(this.config, {
      requireIndependentHosts: this.options.requireIndependentHosts ?? true,
    });
    if (issues.length > 0) {
      throw new Error(`Invalid sharded database configuration: ${issues.join("; ")}`);
    }

    const pgRing = new ShardRouter({
      shardCount: this.config.postgres.shardCount,
      totalSlots: this.config.totalSlots,
      routingVersion: this.config.routingVersion,
      controlShardId: this.config.controlShardId,
    });
    const mongoRing = new ShardRouter({
      shardCount: this.config.mongo.shardCount,
      totalSlots: this.config.totalSlots,
      routingVersion: this.config.routingVersion,
      controlShardId: Math.min(this.config.controlShardId, this.config.mongo.shardCount - 1),
    });
    const redisRing = new ShardRouter({
      shardCount: this.config.redis.shardCount,
      totalSlots: this.config.totalSlots,
      routingVersion: this.config.routingVersion,
      controlShardId: Math.min(this.config.controlShardId, this.config.redis.shardCount - 1),
    });

    const pgPool = new PostgresShardPool({
      endpoints: this.config.postgres.endpoints,
      routingVersion: this.config.routingVersion,
      poolFactory: this.options.pgPoolFactory,
    });
    const mongoPool = new MongoShardPool({
      endpoints: this.config.mongo.endpoints,
      routingVersion: this.config.routingVersion,
      clientFactory: this.options.mongoClientFactory,
    });
    const redisPool = new RedisShardPool({
      endpoints: this.config.redis.endpoints,
      clientFactory: this.options.redisClientFactory,
    });

    const verifyShardMeta = this.options.verifyShardMeta ?? true;
    try {
      await pgPool.initAll({ verifyShardMeta });
      await mongoPool.initAll({ verifyShardMeta });
      await redisPool.initAll();
    } catch (err) {
      await Promise.all([pgPool.closeAll(), mongoPool.closeAll(), redisPool.closeAll()]);
      throw err;
    }

    this.postgres = new PostgresShardRouter(pgRing, pgPool);
    this.mongo = new MongoShardRouter(mongoRing, mongoPool);
    this.redis = new RedisShardRouter(redisRing, redisPool);

    await this.initParents();
    this.initialized = true;

    return { mode: this.config.routingMode, initialized: true };
  }

  public getHealthReport(): DatabaseManagerHealthReport {
    return {
      mode: this.config.routingMode,
      routingVersion: this.config.routingVersion,
      initialized: this.initialized,
      postgres: {
        shardCount: this.config.postgres.shardCount,
        shards: this.postgres ? this.postgres.pool.getHealthSnapshots() : [],
      },
      mongo: {
        topology: this.config.mongo.topology,
        shardCount: this.config.mongo.shardCount,
        shards: this.mongo ? this.mongo.pool.getHealthSnapshots() : [],
      },
      redis: {
        shardCount: this.config.redis.shardCount,
        shards: this.redis ? this.redis.pool.getHealthSnapshots() : [],
      },
      parents: {
        cassandra: this.cassandra
          ? this.cassandra.getHealthSnapshot()
          : {
              mode: this.config.cassandra.mode,
              state: "unconfigured",
              keyspace: this.config.cassandra.keyspace,
            },
        seaweedfs: this.seaweedfs
          ? this.seaweedfs.getHealthSnapshot()
          : {
              state: "inactive",
              configured: this.config.seaweedfs.configured,
            },
      },
    };
  }

  public async close(): Promise<void> {
    await Promise.all([
      this.postgres?.pool.closeAll() ?? Promise.resolve(),
      this.mongo?.pool.closeAll() ?? Promise.resolve(),
      this.redis?.pool.closeAll() ?? Promise.resolve(),
      this.cassandra?.close() ?? Promise.resolve(),
    ]);
    this.seaweedfs?.close();
    this.postgres = null;
    this.mongo = null;
    this.redis = null;
    this.cassandra = null;
    this.seaweedfs = null;
    this.parentRouter = null;
    this.initialized = false;
  }
}
