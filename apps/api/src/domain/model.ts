import type {
  AgentTaskUpdated,
  AgentUsageUpdated,
  ArtifactRegistered,
  CorrectnessCompleted,
  DeviceUpdated,
  MetricUpdated,
  ProfileCompleted,
  TelemetryEvent,
  benchmark,
  mode,
  phase,
} from "../../../../packages/contracts/src/generated";
import type { StudioConfig } from "../../../../packages/shared/src/config";

export type RunStatus =
  | "QUEUED"
  | "RUNNING"
  | "PAUSED"
  | "COMPLETED"
  | "FAILED"
  | "STOPPED";
export type IterationStatus = "RUNNING" | "COMPLETED" | "FAILED" | "STOPPED";
export type ExperimentStatus =
  | "STARTED"
  | "BUILDING"
  | "BUILT"
  | "BUILD_FAILED"
  | "CORRECT"
  | "INCORRECT"
  | "BENCHMARKING"
  | "BENCHMARKED"
  | "ACCEPTED"
  | "REJECTED"
  | "FAILED"
  | "STOPPED";

export interface RunRow extends AgentUsageUpdated {
  id: string;
  operator: string;
  objective: string;
  device_id: string;
  status: RunStatus;
  mode: mode;
  config: StudioConfig;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  current_iteration_id: string | null;
  current_experiment_id: string | null;
  completed_iterations: number;
  phase: phase;
  role: string | null;
  task: string | null;
  tool: string | null;
  tool_summary: string | null;
  baseline_experiment_id: string | null;
  best_experiment_id: string | null;
  best_speedup: number | null;
  heartbeat_at: string | null;
  worker_pid: number | null;
  reason: string | null;
}

export interface IterationRow {
  id: string;
  run_id: string;
  iteration_number: number;
  status: IterationStatus;
  current_phase: phase;
  hypothesis: string | null;
  plan: string[] | null;
  current_task: AgentTaskUpdated | null;
  started_at: string;
  finished_at: string | null;
}

export interface ExperimentRow {
  id: string;
  run_id: string;
  iteration_id: string;
  parent_experiment_id: string | null;
  strategy: string;
  description: string;
  status: ExperimentStatus;
  source_snapshot: string | null;
  language: "cpp" | "python" | "c" | "text" | null;
  source: mode;
  build_passed: boolean | null;
  build_summary: string | null;
  correctness: CorrectnessCompleted | null;
  profile: ProfileCompleted | null;
  latency_us: number | null;
  speedup: number | null;
  accepted: boolean | null;
  reason: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface BenchmarkRow extends benchmark {
  id: number;
  experiment_id: string;
  source: mode;
  timestamp: string;
}

export interface ArtifactRow extends ArtifactRegistered {
  run_id: string;
  iteration_id: string | null;
  experiment_id: string | null;
  source: mode;
  timestamp: string;
}

export interface ExperimentDetail extends ExperimentRow {
  benchmarks: BenchmarkRow[];
  artifacts: ArtifactRow[];
}

export interface DeviceRow
  extends Pick<DeviceUpdated, "device_id" | "cann_version"> {
  model: DeviceUpdated["model"] | null;
  source: DeviceUpdated["source"] | null;
  online: boolean | null;
  health: DeviceUpdated["health"] | null;
  updated_at: string | null;
  active_run_id: string | null;
}

export interface MetricRow extends MetricUpdated {
  id: number;
  timestamp: string;
}

export interface BestVersionRow {
  cursor: number;
  run_id: string;
  experiment_id: string;
  previous_experiment_id: string | null;
  action: "PROMOTED" | "ROLLED_BACK";
  reason: string;
  speedup: number;
  timestamp: string;
}

export interface Page {
  limit: number;
  offset: number;
}
export interface JournalEntry {
  cursor: number;
  event: TelemetryEvent;
}
