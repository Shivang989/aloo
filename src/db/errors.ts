export type DbFamily = "postgres" | "redis" | "mongo";

export class ShardUnavailableError extends Error {
  public readonly family: DbFamily;
  public readonly shardId: number;
  public readonly reason: string;

  constructor(family: DbFamily, shardId: number, reason: string) {
    super(`Shard unavailable: ${family}[${shardId}] (${reason})`);
    this.name = "ShardUnavailableError";
    this.family = family;
    this.shardId = shardId;
    this.reason = reason;
  }
}

export class ShardIdentityMismatchError extends Error {
  public readonly family: DbFamily;
  public readonly expectedShardId: number;
  public readonly actual: string;

  constructor(family: DbFamily, expectedShardId: number, actual: string) {
    super(
      `Shard identity mismatch: ${family}[${expectedShardId}] reported ${actual}`
    );
    this.name = "ShardIdentityMismatchError";
    this.family = family;
    this.expectedShardId = expectedShardId;
    this.actual = actual;
  }
}
