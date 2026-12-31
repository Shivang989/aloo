import type { Db } from "mongodb";
import type { EntityKey } from "./hash-ring";
import { ShardRouter } from "./hash-ring";
import { MongoShardPool } from "../clients/mongo-pool";

export class MongoShardRouter {
  constructor(
    public readonly router: ShardRouter,
    public readonly pool: MongoShardPool
  ) {}

  public routeKey(key: EntityKey): number {
    return this.router.getShardId(key);
  }

  public getDbForKey(key: EntityKey): Pick<Db, "command" | "collection"> {
    return this.pool.getDb(this.routeKey(key));
  }

  public getControlDb(): Pick<Db, "command" | "collection"> {
    return this.pool.getDb(this.router.getControlShardId());
  }

  public async executeForKey<T>(
    key: EntityKey,
    fn: (db: Pick<Db, "command" | "collection">, shardId: number) => Promise<T>
  ): Promise<T> {
    const shardId = this.routeKey(key);
    return this.pool.executeOnShard(shardId, (db) => fn(db, shardId));
  }
}
