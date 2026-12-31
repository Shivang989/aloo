import type { PoolClient } from "pg";
import type { EntityKey } from "./hash-ring";
import { ShardRouter } from "./hash-ring";
import { PostgresShardPool, PgPoolLike } from "../clients/postgres-pool";

export class PostgresShardRouter {
  constructor(
    public readonly router: ShardRouter,
    public readonly pool: PostgresShardPool
  ) {}

  public routeKey(key: EntityKey): number {
    return this.router.getShardId(key);
  }

  public getPoolForKey(key: EntityKey): PgPoolLike {
    return this.pool.getPool(this.routeKey(key));
  }

  public getControlPool(): PgPoolLike {
    return this.pool.getPool(this.router.getControlShardId());
  }

  public async executeForKey<T>(
    key: EntityKey,
    fn: (pool: PgPoolLike, shardId: number) => Promise<T>
  ): Promise<T> {
    const shardId = this.routeKey(key);
    return this.pool.executeOnShard(shardId, (p) => fn(p, shardId));
  }

  public async withTransactionForKey<T>(
    key: EntityKey,
    fn: (client: PoolClient, shardId: number) => Promise<T>
  ): Promise<T> {
    const shardId = this.routeKey(key);
    return this.pool.withTransaction(shardId, (client) => fn(client, shardId));
  }

  public async withControlTransaction<T>(
    fn: (client: PoolClient, shardId: number) => Promise<T>
  ): Promise<T> {
    const shardId = this.router.getControlShardId();
    return this.pool.withTransaction(shardId, (client) => fn(client, shardId));
  }
}
