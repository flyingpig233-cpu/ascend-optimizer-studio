import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  TelemetryEvent,
  mode,
} from "../../../../packages/contracts/src/generated";
import {
  defaultConfig,
  identifier,
  studioConfig,
} from "../../../../packages/shared/src/config";
import type { StudioConfig } from "../../../../packages/shared/src/config";
import { DomainError } from "../domain/errors";
import type { JournalEntry, RunRow } from "../domain/model";
import { timestampKey } from "../domain/workflow";
import type { StudioDatabase } from "./database";
import { migrate } from "./migrations";
import { ensureDevice, projectDevice, projectRun } from "./projection";
import { RepositoryQueries } from "./queries";

export type { RunRow } from "../domain/model";

export class Repository extends RepositoryQueries {
  constructor(database: StudioDatabase) {
    super(database);
    migrate(database);
  }

  createRun(id: string, config: StudioConfig, mode: mode): RunRow {
    const parsed = studioConfig.safeParse(config);
    if (
      !identifier.safeParse(id).success ||
      !parsed.success ||
      (mode !== "fake" && mode !== "ascend")
    ) {
      throw new DomainError(400, "Invalid run ID, configuration or mode");
    }
    const { sqlite } = this.database;
    return this.database.transaction(() => {
      if (sqlite.prepare("SELECT 1 FROM runs WHERE id = ?").get(id))
        throw new DomainError(409, "Run ID is already in use");
      const { data } = parsed;
      ensureDevice(sqlite, data.device_id);
      const now = timestampKey(new Date().toISOString());
      sqlite
        .prepare(
          `INSERT INTO runs (id, operator, objective, device_id, status, mode, config, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
        )
        .run(
          id,
          data.operator,
          data.objective,
          data.device_id,
          mode,
          JSON.stringify(data),
          now,
          now,
        );
      return this.getRun(id)!;
    });
  }

  getConfig(): StudioConfig {
    const row = this.database.sqlite
      .prepare("SELECT config FROM studio_config WHERE id = 1")
      .get();
    return typeof row?.config === "string"
      ? studioConfig.parse(JSON.parse(row.config))
      : structuredClone(defaultConfig);
  }

  putConfig(config: StudioConfig): StudioConfig {
    const parsed = studioConfig.safeParse(config);
    if (!parsed.success)
      throw new DomainError(400, "Invalid Studio configuration");
    this.database.sqlite
      .prepare(
        `INSERT INTO studio_config (id, config) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET config = excluded.config`,
      )
      .run(JSON.stringify(parsed.data));
    return parsed.data;
  }

  ingest(
    event: TelemetryEvent,
    content?: Buffer,
  ): { cursor: number; duplicate: boolean } {
    return this.database.transaction(() => {
      const { sqlite } = this.database;
      const found = sqlite
        .prepare("SELECT cursor, data FROM events WHERE event_id = ?")
        .get(event.event_id) as { cursor: number; data: string } | undefined;
      if (found && !isDeepStrictEqual(JSON.parse(found.data), event)) {
        throw new DomainError(
          409,
          "Event ID was already used for different content",
        );
      }
      if (event.event_type === "artifact.registered") {
        if (
          content === undefined ||
          content.length !== event.payload.size ||
          createHash("sha256").update(content).digest("hex") !==
            event.payload.sha256
        ) {
          throw new DomainError(
            400,
            "Artifact size or SHA-256 does not match its content",
          );
        }
      } else if (content !== undefined) {
        throw new DomainError(
          400,
          "Only artifact registration accepts binary content",
        );
      }
      if (found) return { cursor: found.cursor, duplicate: true };

      const run =
        event.run_id === undefined ? undefined : this.getRun(event.run_id);
      if (event.run_id !== undefined && run === undefined)
        throw new DomainError(404, "Run does not exist");
      const timestamp = timestampKey(event.timestamp);
      const inserted = sqlite
        .prepare(
          `INSERT INTO events (event_id, sequence, run_id, iteration_id, experiment_id, event_type, level, timestamp, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.event_id,
          event.sequence,
          event.run_id ?? null,
          event.iteration_id ?? null,
          event.experiment_id ?? null,
          event.event_type,
          event.level,
          timestamp,
          JSON.stringify(event),
        );
      const cursor = Number(inserted.lastInsertRowid);
      if (
        event.event_type === "device.updated" ||
        event.event_type === "metric.updated"
      ) {
        projectDevice(sqlite, event, cursor, timestamp);
      } else {
        projectRun(sqlite, run!, event, cursor, timestamp, content);
      }
      return { cursor, duplicate: false };
    });
  }

  eventsAfter(cursor: number, limit: number, runId?: string): JournalEntry[] {
    const sqlite = this.database.sqlite;
    const rows = (
      runId === undefined
        ? sqlite
            .prepare(
              "SELECT cursor, data FROM events WHERE cursor > ? ORDER BY cursor LIMIT ?",
            )
            .all(cursor, limit)
        : sqlite
            .prepare(
              "SELECT cursor, data FROM events WHERE run_id = ? AND cursor > ? ORDER BY cursor LIMIT ?",
            )
            .all(runId, cursor, limit)
    ) as { cursor: number; data: string }[];
    return rows.map((row) => ({
      cursor: row.cursor,
      event: JSON.parse(row.data) as TelemetryEvent,
    }));
  }

  latestCursor(): number {
    const row = this.database.sqlite
      .prepare("SELECT coalesce(max(cursor), 0) AS latest FROM events")
      .get();
    return Number(row?.latest);
  }
}
