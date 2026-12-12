import { Database } from "bun:sqlite";
import { applyMigration, loadMigrations } from "../src/core/db";

/**
 * Apply migrations 1..throughVersion (inclusive) to a fresh DB at `dbPath`.
 * Lets tests seed pre-existing schema state before a later migration runs
 * via the production code path.
 */
export function applyMigrations(dbPath: string, throughVersion: number): void {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(
    `CREATE TABLE IF NOT EXISTS _migrations (
       version INTEGER PRIMARY KEY,
       applied_at INTEGER NOT NULL
     )`,
  );
  for (const migration of loadMigrations()) {
    if (migration.version > throughVersion) break;
    applyMigration(db, migration);
  }
  db.close();
}
