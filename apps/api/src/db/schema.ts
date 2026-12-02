import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { TelemetryEvent } from "../../../../packages/contracts/src/generated";
import type {
  ArtifactRow,
  BenchmarkRow,
  BestVersionRow,
  DeviceRow,
  ExperimentRow,
  IterationRow,
  MetricRow,
} from "../domain/model";

export const iterations = sqliteTable("iterations", {
  id: text().notNull(),
  run_id: text().notNull(),
  iteration_number: integer().notNull(),
  status: text().$type<IterationRow["status"]>().notNull(),
  current_phase: text().$type<IterationRow["current_phase"]>().notNull(),
  hypothesis: text(),
  plan: text({ mode: "json" }).$type<string[]>(),
  current_task: text({ mode: "json" }).$type<
    NonNullable<IterationRow["current_task"]>
  >(),
  started_at: text().notNull(),
  finished_at: text(),
});

export const experiments = sqliteTable("experiments", {
  id: text().notNull(),
  run_id: text().notNull(),
  iteration_id: text().notNull(),
  parent_experiment_id: text(),
  strategy: text().notNull(),
  description: text().notNull(),
  status: text().$type<ExperimentRow["status"]>().notNull(),
  source_snapshot: text(),
  language: text().$type<NonNullable<ExperimentRow["language"]>>(),
  source: text().$type<ExperimentRow["source"]>().notNull(),
  build_passed: integer({ mode: "boolean" }),
  build_summary: text(),
  correctness: text({ mode: "json" }).$type<
    NonNullable<ExperimentRow["correctness"]>
  >(),
  profile: text({ mode: "json" }).$type<
    NonNullable<ExperimentRow["profile"]>
  >(),
  latency_us: real(),
  speedup: real(),
  accepted: integer({ mode: "boolean" }),
  reason: text(),
  created_at: text().notNull(),
  finished_at: text(),
  created_cursor: integer().notNull(),
});

export const benchmarks = sqliteTable("benchmark_results", {
  id: integer().notNull(),
  experiment_id: text().notNull(),
  source: text().$type<BenchmarkRow["source"]>().notNull(),
  shape: text({ mode: "json" }).$type<BenchmarkRow["shape"]>().notNull(),
  dtype: text().$type<BenchmarkRow["dtype"]>().notNull(),
  latency_us: real().notNull(),
  throughput: real().notNull(),
  warmup_count: integer().notNull(),
  repeat_count: integer().notNull(),
  device_model: text().notNull(),
  cann_version: text(),
  timestamp: text().notNull(),
});

export const artifacts = sqliteTable("artifacts", {
  artifact_id: text().notNull(),
  run_id: text().notNull(),
  iteration_id: text(),
  experiment_id: text(),
  source: text().$type<ArtifactRow["source"]>().notNull(),
  name: text().notNull(),
  kind: text().$type<ArtifactRow["kind"]>().notNull(),
  media_type: text().$type<ArtifactRow["media_type"]>().notNull(),
  sha256: text().notNull(),
  size: integer().notNull(),
  timestamp: text().notNull(),
  event_cursor: integer().notNull(),
});

export const devices = sqliteTable("devices", {
  device_id: text().notNull(),
  model: text(),
  source: text().$type<NonNullable<DeviceRow["source"]>>(),
  cann_version: text(),
  online: integer({ mode: "boolean" }),
  health: text().$type<NonNullable<DeviceRow["health"]>>(),
  updated_at: text(),
});

export const metrics = sqliteTable("metric_samples", {
  id: integer().notNull(),
  device_id: text().notNull(),
  name: text().$type<MetricRow["name"]>().notNull(),
  value: real(),
  unit: text().$type<MetricRow["unit"]>().notNull(),
  source: text().$type<MetricRow["source"]>().notNull(),
  availability: text().$type<MetricRow["availability"]>().notNull(),
  timestamp: text().notNull(),
});

export const events = sqliteTable("events", {
  cursor: integer().notNull(),
  event_id: text().notNull(),
  run_id: text(),
  event_type: text().notNull(),
  level: text().notNull(),
  event: text("data", { mode: "json" }).$type<TelemetryEvent>().notNull(),
});

export const bestHistory = sqliteTable("best_version_history", {
  cursor: integer().notNull(),
  run_id: text().notNull(),
  experiment_id: text().notNull(),
  previous_experiment_id: text(),
  action: text().$type<BestVersionRow["action"]>().notNull(),
  reason: text().notNull(),
  speedup: real().notNull(),
  timestamp: text().notNull(),
});
