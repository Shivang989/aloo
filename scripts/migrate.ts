import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { Pool } from "pg";
import { buildPostgresPoolConfig } from "../src/database/config";
import {
  CORE_MIGRATION_LOCK_ID,
  OPS_MIGRATION_LOCK_ID,
  withMigrationAdvisoryLock,
} from "../src/database/migration-lock";
import { logger } from "../src/observability/logger";

dotenv.config();

async function runDirectoryMigrations(
  name: string,
  connectionString: string | undefined,
  folderPath: string,
  lockId: number
): Promise<void> {
  if (!connectionString) {
    throw new Error(`Missing connection string for ${name}`);
  }

  const pool = new Pool(buildPostgresPoolConfig(connectionString, 2));
  const client = await pool.connect();

  try {
    await withMigrationAdvisoryLock(client, lockId, async () => {
      const files = fs
        .readdirSync(folderPath)
        .filter((f) => f.endsWith(".sql"))
        .sort();

      for (const file of files) {
        const sql = fs.readFileSync(path.join(folderPath, file), "utf8");
        await client.query(sql);
        logger.info("migration_file_applied", { db: name, file });
      }
    });
  } finally {
    client.release();
    await pool.end();
  }
}

async function main(): Promise<void> {
  const rootDir = path.resolve(__dirname, "../../migrations");
  await runDirectoryMigrations(
    "aloo_core",
    process.env.CORE_DATABASE_URL,
    path.join(rootDir, "core"),
    CORE_MIGRATION_LOCK_ID
  );
  await runDirectoryMigrations(
    "aloo_ops",
    process.env.OPS_DATABASE_URL,
    path.join(rootDir, "operations"),
    OPS_MIGRATION_LOCK_ID
  );
  logger.info("migrations_completed");
}

main().catch((err) => {
  logger.error("migration_failed", { error: err });
  process.exit(1);
});
