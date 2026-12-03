import type { StudioDatabase } from "./database";

const initial = `
CREATE TABLE studio_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config TEXT NOT NULL CHECK (json_valid(config))
) STRICT;

CREATE TABLE devices (
  device_id TEXT PRIMARY KEY,
  model TEXT,
  source TEXT CHECK (source IN ('fake', 'ascend', 'host')),
  cann_version TEXT,
  online INTEGER CHECK (online IN (0, 1)),
  health TEXT CHECK (health IN ('healthy', 'degraded', 'unknown', 'offline')),
  updated_at TEXT,
  CHECK ((updated_at IS NULL AND model IS NULL AND source IS NULL AND online IS NULL AND health IS NULL)
      OR (updated_at IS NOT NULL AND model IS NOT NULL AND source IS NOT NULL AND online IS NOT NULL AND health IS NOT NULL))
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  operator TEXT NOT NULL,
  objective TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED', 'STOPPED')),
  mode TEXT NOT NULL CHECK (mode IN ('fake', 'ascend')),
  config TEXT NOT NULL CHECK (json_valid(config)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  current_iteration_id TEXT,
  current_experiment_id TEXT,
  completed_iterations INTEGER NOT NULL DEFAULT 0 CHECK (completed_iterations >= 0),
  phase TEXT NOT NULL DEFAULT 'IDLE' CHECK (phase IN ('IDLE', 'ANALYZING', 'PLANNING', 'DEVELOPING', 'REVIEWING', 'COMPILING', 'CORRECTNESS', 'BENCHMARKING', 'PROFILING', 'EVALUATING', 'COMMITTING')),
  role TEXT,
  task TEXT,
  tool TEXT,
  tool_summary TEXT,
  tokens INTEGER NOT NULL DEFAULT 0 CHECK (tokens >= 0),
  llm_calls INTEGER NOT NULL DEFAULT 0 CHECK (llm_calls >= 0),
  retries INTEGER NOT NULL DEFAULT 0 CHECK (retries >= 0),
  baseline_experiment_id TEXT,
  best_experiment_id TEXT,
  best_speedup REAL CHECK (best_speedup > 0),
  heartbeat_at TEXT,
  worker_pid INTEGER CHECK (worker_pid > 0),
  reason TEXT,
  FOREIGN KEY (id, current_iteration_id) REFERENCES iterations(run_id, id),
  FOREIGN KEY (id, current_iteration_id, current_experiment_id) REFERENCES experiments(run_id, iteration_id, id),
  FOREIGN KEY (id, baseline_experiment_id) REFERENCES experiments(run_id, id),
  FOREIGN KEY (id, best_experiment_id) REFERENCES experiments(run_id, id),
  CHECK (current_experiment_id IS NULL OR current_iteration_id IS NOT NULL),
  CHECK ((status IN ('COMPLETED', 'FAILED', 'STOPPED')) = (finished_at IS NOT NULL)),
  CHECK (status NOT IN ('RUNNING', 'PAUSED', 'COMPLETED') OR started_at IS NOT NULL),
  CHECK ((best_experiment_id IS NULL) = (best_speedup IS NULL)),
  CHECK (best_experiment_id IS NULL OR baseline_experiment_id IS NOT NULL)
) STRICT;
CREATE INDEX runs_created ON runs(created_at DESC, id DESC);
CREATE INDEX runs_device_active ON runs(device_id, started_at DESC) WHERE status IN ('RUNNING', 'PAUSED');

CREATE TABLE iterations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  iteration_number INTEGER NOT NULL CHECK (iteration_number >= 1),
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'STOPPED')),
  current_phase TEXT NOT NULL DEFAULT 'IDLE' CHECK (current_phase IN ('IDLE', 'ANALYZING', 'PLANNING', 'DEVELOPING', 'REVIEWING', 'COMPILING', 'CORRECTNESS', 'BENCHMARKING', 'PROFILING', 'EVALUATING', 'COMMITTING')),
  hypothesis TEXT,
  plan TEXT CHECK (plan IS NULL OR json_valid(plan)),
  current_task TEXT CHECK (current_task IS NULL OR json_valid(current_task)),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (run_id, id),
  UNIQUE (run_id, iteration_number),
  CHECK ((status = 'RUNNING') = (finished_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX iterations_one_active ON iterations(run_id) WHERE status = 'RUNNING';

CREATE TABLE experiments (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  iteration_id TEXT NOT NULL,
  parent_experiment_id TEXT,
  strategy TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('STARTED', 'BUILDING', 'BUILT', 'BUILD_FAILED', 'CORRECT', 'INCORRECT', 'BENCHMARKING', 'BENCHMARKED', 'ACCEPTED', 'REJECTED', 'FAILED', 'STOPPED')),
  source_snapshot TEXT,
  language TEXT CHECK (language IN ('cpp', 'python', 'c', 'text')),
  source TEXT NOT NULL CHECK (source IN ('fake', 'ascend')),
  build_passed INTEGER CHECK (build_passed IN (0, 1)),
  build_summary TEXT,
  correctness TEXT CHECK (correctness IS NULL OR json_valid(correctness)),
  profile TEXT CHECK (profile IS NULL OR json_valid(profile)),
  latency_us REAL CHECK (latency_us > 0),
  speedup REAL CHECK (speedup > 0),
  accepted INTEGER CHECK (accepted IN (0, 1)),
  reason TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  created_cursor INTEGER NOT NULL REFERENCES events(cursor),
  FOREIGN KEY (run_id, iteration_id) REFERENCES iterations(run_id, id),
  FOREIGN KEY (run_id, parent_experiment_id) REFERENCES experiments(run_id, id),
  UNIQUE (run_id, id),
  UNIQUE (run_id, iteration_id, id),
  CHECK (parent_experiment_id IS NULL OR parent_experiment_id <> id),
  CHECK ((status IN ('ACCEPTED', 'REJECTED', 'FAILED', 'STOPPED')) = (finished_at IS NOT NULL)),
  CHECK (status <> 'ACCEPTED' OR (accepted IS 1 AND build_passed IS 1 AND json_extract(correctness, '$.passed') IS 1
    AND source_snapshot IS NOT NULL AND language IS NOT NULL AND latency_us IS NOT NULL AND speedup IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR accepted IS 0)
) STRICT;
CREATE INDEX experiments_run_order ON experiments(run_id, created_cursor DESC);
CREATE INDEX experiments_iteration_order ON experiments(run_id, iteration_id, created_cursor DESC);
CREATE INDEX experiments_parent ON experiments(run_id, parent_experiment_id);

CREATE TABLE events (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  run_id TEXT REFERENCES runs(id),
  iteration_id TEXT,
  experiment_id TEXT,
  event_type TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
  timestamp TEXT NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data)),
  FOREIGN KEY (run_id, iteration_id) REFERENCES iterations(run_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (run_id, iteration_id, experiment_id) REFERENCES experiments(run_id, iteration_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (iteration_id IS NULL OR run_id IS NOT NULL),
  CHECK (experiment_id IS NULL OR iteration_id IS NOT NULL)
) STRICT;
CREATE INDEX events_run_cursor ON events(run_id, cursor);
CREATE INDEX events_run_type_cursor ON events(run_id, event_type, cursor);
CREATE INDEX events_run_level_cursor ON events(run_id, level, cursor);

CREATE TABLE benchmark_results (
  id INTEGER PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id),
  source TEXT NOT NULL CHECK (source IN ('fake', 'ascend')),
  shape TEXT NOT NULL CHECK (json_valid(shape) AND json_type(shape) = 'array'),
  dtype TEXT NOT NULL CHECK (dtype IN ('float16', 'float32', 'bfloat16')),
  latency_us REAL NOT NULL CHECK (latency_us > 0),
  throughput REAL NOT NULL CHECK (throughput >= 0),
  warmup_count INTEGER NOT NULL CHECK (warmup_count BETWEEN 0 AND 1000),
  repeat_count INTEGER NOT NULL CHECK (repeat_count BETWEEN 1 AND 10000),
  device_model TEXT NOT NULL,
  cann_version TEXT,
  timestamp TEXT NOT NULL,
  CHECK (source <> 'ascend' OR (length(trim(device_model)) > 0 AND cann_version IS NOT NULL AND length(trim(cann_version)) > 0))
) STRICT;
CREATE INDEX benchmark_experiment ON benchmark_results(experiment_id, id);

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  iteration_id TEXT,
  experiment_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('fake', 'ascend')),
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('source', 'build', 'correctness', 'benchmark', 'profile', 'agent')),
  media_type TEXT NOT NULL CHECK (media_type IN ('text/plain', 'application/json', 'text/csv', 'application/octet-stream', 'application/zip')),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK (size BETWEEN 0 AND 1048576),
  content BLOB NOT NULL CHECK (length(content) = size),
  timestamp TEXT NOT NULL,
  event_cursor INTEGER NOT NULL UNIQUE REFERENCES events(cursor),
  FOREIGN KEY (run_id, iteration_id) REFERENCES iterations(run_id, id),
  FOREIGN KEY (run_id, iteration_id, experiment_id) REFERENCES experiments(run_id, iteration_id, id),
  CHECK (experiment_id IS NULL OR iteration_id IS NOT NULL)
) STRICT;
CREATE INDEX artifacts_run ON artifacts(run_id, event_cursor DESC);
CREATE INDEX artifacts_experiment ON artifacts(experiment_id, event_cursor DESC);
CREATE TRIGGER artifacts_no_update BEFORE UPDATE ON artifacts BEGIN
  SELECT RAISE(ABORT, 'Artifacts are immutable');
END;
CREATE TRIGGER artifacts_no_delete BEFORE DELETE ON artifacts BEGIN
  SELECT RAISE(ABORT, 'Artifacts are immutable');
END;

CREATE TABLE metric_samples (
  id INTEGER PRIMARY KEY REFERENCES events(cursor),
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  name TEXT NOT NULL CHECK (name IN ('npu.utilization', 'npu.memory.used', 'npu.memory.total', 'npu.temperature', 'npu.power', 'host.cpu', 'host.memory', 'npu.ai_core.utilization', 'npu.memory.bandwidth')),
  value REAL CHECK (value >= 0),
  unit TEXT NOT NULL CHECK (unit IN ('%', 'MiB', '°C', 'W', 'GB/s')),
  source TEXT NOT NULL CHECK (source IN ('fake', 'ascend', 'host')),
  availability TEXT NOT NULL CHECK (availability IN ('available', 'unavailable', 'unsupported')),
  timestamp TEXT NOT NULL,
  CHECK ((availability = 'available') = (value IS NOT NULL))
) STRICT;
CREATE INDEX metric_by_device_time ON metric_samples(device_id, timestamp DESC, id DESC);
CREATE INDEX metric_by_identity_time ON metric_samples(device_id, name, source, timestamp DESC, id DESC);
CREATE INDEX metric_by_time ON metric_samples(timestamp DESC, id DESC);

CREATE TABLE best_version_history (
  cursor INTEGER PRIMARY KEY REFERENCES events(cursor),
  run_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  previous_experiment_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('PROMOTED', 'ROLLED_BACK')),
  reason TEXT NOT NULL,
  speedup REAL NOT NULL CHECK (speedup > 0),
  timestamp TEXT NOT NULL,
  FOREIGN KEY (run_id, experiment_id) REFERENCES experiments(run_id, id),
  FOREIGN KEY (run_id, previous_experiment_id) REFERENCES experiments(run_id, id),
  CHECK (previous_experiment_id IS NULL OR experiment_id <> previous_experiment_id),
  CHECK (action <> 'ROLLED_BACK' OR previous_experiment_id IS NOT NULL)
) STRICT;
CREATE INDEX best_history_run ON best_version_history(run_id, cursor DESC);
`;

export function migrate(database: StudioDatabase): void {
  database.transaction(() => {
    const version = database.sqlite
      .prepare("PRAGMA user_version")
      .get()?.user_version;
    if (version === 4) return;
    if (version !== 0 && version !== 1 && version !== 2 && version !== 3)
      throw new Error(
        `Unsupported Studio database version: ${String(version)}`,
      );
    if (version === 0) database.sqlite.exec(initial);
    if (version === 0 || version === 1)
      database.sqlite.exec(
        "CREATE INDEX runs_pending_launch ON runs(created_at, id) WHERE status = 'QUEUED'",
      );
    if (version === 3)
      database.sqlite.exec(
        "ALTER TABLE opencode_go_plans RENAME TO opencode_go_plans_v3",
      );
    database.sqlite.exec(`
      CREATE TABLE opencode_go_plans (
        run_id TEXT NOT NULL REFERENCES runs(id),
        iteration INTEGER NOT NULL CHECK (iteration >= 1),
        response TEXT CHECK (response IS NULL OR json_valid(response)),
        PRIMARY KEY (run_id, iteration)
      ) STRICT;
    `);
    if (version === 3)
      database.sqlite.exec(`
        INSERT INTO opencode_go_plans (run_id, iteration, response)
          SELECT run_id, iteration, response FROM opencode_go_plans_v3;
        DROP TABLE opencode_go_plans_v3;
      `);
    database.sqlite.exec("PRAGMA user_version = 4");
  });
}
