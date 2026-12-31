import type { EntityKey } from "./hash-ring";
import { ShardRouter } from "./hash-ring";
import { RedisShardPool, RedisClientLike } from "../clients/redis-pool";

export class RedisShardRouter {
  constructor(
    public readonly router: ShardRouter,
    public readonly pool: RedisShardPool
  ) {}

  public routeKey(key: EntityKey): number {
    return this.router.getShardId(key);
  }

  public getClientForKey(key: EntityKey): RedisClientLike | null {
    return this.pool.getClient(this.routeKey(key));
  }

  public getClientForShard(shardId: number): RedisClientLike | null {
    return this.pool.getClient(shardId);
  }

  public async runForKey<T>(
    key: EntityKey,
    op: (client: RedisClientLike, shardId: number) => Promise<T>
  ): Promise<T> {
    const shardId = this.routeKey(key);
    return this.pool.runOnShard(shardId, (client) => op(client, shardId));
  }
}
