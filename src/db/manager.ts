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
import { PostgresShardRouter } from "./router/postgres-router";
import { RedisShardRouter } from "./router/redis-router";
import { MongoShardRouter } from "./router/mongo-router";
import { logger } from "../observability/logger";

export interface DatabaseManagerOptions {
  requireIndependentHosts?: boolean;
  verifyShardMeta?: boolean;
  pgPoolFactory?: PgPoolFactory;
  redisClientFactory?: RedisClientFactory;
  mongoClientFactory?: MongoClientFactory;
}

export interface DatabaseManagerHealthReport {
  mode: RoutingMode;
  routingVersion: string;
  initialized: boolean;
  postgres: { shardCount: number; shards: ShardHealthSnapshot[] };
  mongo: { topology: string; shardCount: number; shards: ShardHealthSnapshot[] };
  redis: { shardCount: number; shards: ShardHealthSnapshot[] };
}

export class DatabaseManager {
  public readonly config: ArchitectureConfig;
  private readonly options: DatabaseManagerOptions;
  private initialized = false;

  public postgres: PostgresShardRouter | null = null;
  public mongo: MongoShardRouter | null = null;
  public redis: RedisShardRouter | null = null;

  constructor(config: ArchitectureConfig, options: DatabaseManagerOptions = {}) {
    this.config = config;
    this.options = options;
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  public async init(): Promise<{ mode: RoutingMode; initialized: boolean }> {
    if (this.config.routingMode === "legacy") {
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
      await redisPool.initAll(); // Non-fatal if cache shards start degraded
    } catch (err) {
      await Promise.all([pgPool.closeAll(), mongoPool.closeAll(), redisPool.closeAll()]);
      throw err;
    }

    this.postgres = new PostgresShardRouter(pgRing, pgPool);
    this.mongo = new MongoShardRouter(mongoRing, mongoPool);
    this.redis = new RedisShardRouter(redisRing, redisPool);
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
    };
  }

  public async close(): Promise<void> {
    await Promise.all([
      this.postgres?.pool.closeAll() ?? Promise.resolve(),
      this.mongo?.pool.closeAll() ?? Promise.resolve(),
      this.redis?.pool.closeAll() ?? Promise.resolve(),
    ]);
    this.postgres = null;
    this.mongo = null;
    this.redis = null;
    this.initialized = false;
  }
}
