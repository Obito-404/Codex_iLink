import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export function migrateState(database: DatabaseSync): void {
  const migrations = [
    "./migrations/001-initial.sql",
    "./migrations/002-list-snapshots.sql",
    "./migrations/003-turn-scheduler.sql",
    "./migrations/004-desktop-observations.sql",
    "./migrations/005-desktop-observation-tombstones.sql",
    "./migrations/006-durable-turn-input.sql",
    "./migrations/007-thread-permission-profiles.sql",
    "./migrations/008-pending-desktop-notifications.sql",
    "./migrations/009-outbound-attachment-intents.sql",
    "./migrations/010-user-timing-settings.sql",
    "./migrations/011-thread-permission-settings.sql",
    "./migrations/012-outbound-attachment-provenance.sql",
    "./migrations/013-transport-retention-indexes.sql",
    "./migrations/014-drop-thread-permission-profiles.sql",
    "./migrations/015-default-thread-permissions.sql",
    "./migrations/016-terminal-notification-jobs.sql",
    "./migrations/017-bridge-recovery.sql",
    "./migrations/018-quote-routes.sql",
    "./migrations/019-reply-delivery.sql",
    "./migrations/020-runtime-metrics.sql",
  ];
  const observed = database.prepare("PRAGMA user_version").get() as
    | { user_version: number }
    | undefined;
  const observedVersion = observed?.user_version ?? 0;
  if (observedVersion < 0 || observedVersion > migrations.length) {
    throw new Error(`unsupported schema version ${String(observedVersion)}`);
  }
  if (observedVersion === migrations.length) return;

  database.exec("BEGIN IMMEDIATE");
  try {
    const current = database.prepare("PRAGMA user_version").get() as
      | { user_version: number }
      | undefined;
    let version = current?.user_version ?? 0;
    if (version < 0 || version > migrations.length) {
      throw new Error(`unsupported schema version ${String(version)}`);
    }
    while (version < migrations.length) {
      const nextVersion = version + 1;
      const resource = migrations[version];
      if (!resource) {
        throw new Error(`missing migration ${String(nextVersion)}`);
      }
      const packageRoot = process.env.CODEX_ILINK_PACKAGE_ROOT;
      const migrationPath = packageRoot
        ? join(
            packageRoot,
            "dist",
            "bridge",
            "migrations",
            basename(resource),
          )
        : new URL(resource, import.meta.url);
      const sql = readFileSync(migrationPath, "utf8");
      database.exec(sql);
      database.exec(`PRAGMA user_version = ${String(nextVersion)}`);
      version = nextVersion;
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
