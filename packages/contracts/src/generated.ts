// Generated from telemetry-v1.schema.json by scripts/generate-contracts.ts.
export type identifier = string;
export type phase =
  | "IDLE"
  | "ANALYZING"
  | "PLANNING"
  | "DEVELOPING"
  | "REVIEWING"
  | "COMPILING"
  | "CORRECTNESS"
  | "BENCHMARKING"
  | "PROFILING"
  | "EVALUATING"
  | "COMMITTING";
export type mode = "fake" | "ascend";
export type source = "fake" | "ascend" | "host";
export type level = "debug" | "info" | "warn" | "error";
export type timestamp = string;
export type shape = Array<number>;
export type dtype = "float16" | "float32" | "bfloat16";
export type metricName =
  | "npu.utilization"
  | "npu.memory.used"
  | "npu.memory.total"
  | "npu.temperature"
  | "npu.power"
  | "host.cpu"
  | "host.memory"
  | "npu.ai_core.utilization"
  | "npu.memory.bandwidth";
export type availability = "available" | "unavailable" | "unsupported";
export type artifactKind =
  | "source"
  | "build"
  | "correctness"
  | "benchmark"
  | "profile"
  | "agent";
export type benchmark = {
  shape: shape;
  dtype: dtype;
  latency_us: number;
  throughput: number;
  warmup_count: number;
  repeat_count: number;
  device_model: string;
  cann_version: string | null;
};
export type RunStarted = { mode: mode };
export type RunPaused = Record<string, never>;
export type RunResumed = Record<string, never>;
export type RunCompleted = Record<string, never>;
export type RunFailed = { reason: string };
export type RunStopped = { reason: string };
export type IterationStarted = { number: number };
export type IterationCompleted = Record<string, never>;
export type AgentPhaseChanged = { phase: phase };
export type AgentHypothesisCreated = { hypothesis: string };
export type AgentPlanCreated = { steps: Array<string> };
export type AgentTaskUpdated = { role: string; task: string };
export type AgentUsageUpdated = {
  tokens: number;
  llm_calls: number;
  retries: number;
};
export type ToolStarted = { tool: string; summary: string };
export type ToolCompleted = { tool: string; summary: string };
export type ToolFailed = { tool: string; reason: string };
export type ExperimentStarted = {
  parent_experiment_id: identifier | null;
  strategy: string;
  description: string;
};
export type CodeChanged = {
  snapshot: string;
  language: "cpp" | "python" | "c" | "text";
};
export type BuildStarted = Record<string, never>;
export type BuildCompleted = { passed: boolean; summary: string };
export type CorrectnessCompleted = {
  passed: boolean;
  max_abs_error: number;
  max_rel_error: number;
  summary: string;
};
export type BenchmarkStarted = Record<string, never>;
export type BenchmarkCompleted = { source: mode; results: Array<benchmark> };
export type ProfileCompleted = { summary: string; artifact_id: identifier };
export type ExperimentAccepted = { reason: string };
export type ExperimentRejected = { reason: string };
export type Best_versionUpdated = { reason: string };
export type Best_versionRolled_back = { reason: string };
export type DeviceUpdated = {
  device_id: string;
  model: string;
  source: source;
  cann_version: string | null;
  online: boolean;
  health: "healthy" | "degraded" | "unknown" | "offline";
};
export type MetricUpdated = {
  device_id: string;
  name: metricName;
  value: number | null;
  unit: "%" | "MiB" | "°C" | "W" | "GB/s";
  source: source;
  availability: availability;
};
export type AgentHeartbeat = { pid: number };
export type ArtifactRegistered = {
  artifact_id: string;
  name: string;
  kind: artifactKind;
  media_type:
    | "text/plain"
    | "application/json"
    | "text/csv"
    | "application/octet-stream"
    | "application/zip";
  sha256: string;
  size: number;
};
export type EventType =
  | "run.started"
  | "run.paused"
  | "run.resumed"
  | "run.completed"
  | "run.failed"
  | "run.stopped"
  | "iteration.started"
  | "iteration.completed"
  | "agent.phase.changed"
  | "agent.hypothesis.created"
  | "agent.plan.created"
  | "agent.task.updated"
  | "agent.usage.updated"
  | "tool.started"
  | "tool.completed"
  | "tool.failed"
  | "experiment.started"
  | "code.changed"
  | "build.started"
  | "build.completed"
  | "correctness.completed"
  | "benchmark.started"
  | "benchmark.completed"
  | "profile.completed"
  | "experiment.accepted"
  | "experiment.rejected"
  | "best_version.updated"
  | "best_version.rolled_back"
  | "device.updated"
  | "metric.updated"
  | "agent.heartbeat"
  | "artifact.registered";
export type EventBase = {
  schema_version: 1;
  event_id: identifier;
  sequence: number;
  timestamp: timestamp;
  level: level;
};
export type EventPayloads = {
  "run.started": RunStarted;
  "run.paused": RunPaused;
  "run.resumed": RunResumed;
  "run.completed": RunCompleted;
  "run.failed": RunFailed;
  "run.stopped": RunStopped;
  "iteration.started": IterationStarted;
  "iteration.completed": IterationCompleted;
  "agent.phase.changed": AgentPhaseChanged;
  "agent.hypothesis.created": AgentHypothesisCreated;
  "agent.plan.created": AgentPlanCreated;
  "agent.task.updated": AgentTaskUpdated;
  "agent.usage.updated": AgentUsageUpdated;
  "tool.started": ToolStarted;
  "tool.completed": ToolCompleted;
  "tool.failed": ToolFailed;
  "experiment.started": ExperimentStarted;
  "code.changed": CodeChanged;
  "build.started": BuildStarted;
  "build.completed": BuildCompleted;
  "correctness.completed": CorrectnessCompleted;
  "benchmark.started": BenchmarkStarted;
  "benchmark.completed": BenchmarkCompleted;
  "profile.completed": ProfileCompleted;
  "experiment.accepted": ExperimentAccepted;
  "experiment.rejected": ExperimentRejected;
  "best_version.updated": Best_versionUpdated;
  "best_version.rolled_back": Best_versionRolled_back;
  "device.updated": DeviceUpdated;
  "metric.updated": MetricUpdated;
  "agent.heartbeat": AgentHeartbeat;
  "artifact.registered": ArtifactRegistered;
};
export type EventContexts = {
  "run.started": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
  "run.paused": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
  "run.resumed": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
  "run.completed": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
  "run.failed": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
  "run.stopped": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
  "iteration.started": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "iteration.completed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "agent.phase.changed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "agent.hypothesis.created": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "agent.plan.created": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "agent.task.updated": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "agent.usage.updated": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
  "tool.started": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "tool.completed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "tool.failed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id?: identifier;
  };
  "experiment.started": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "code.changed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "build.started": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "build.completed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "correctness.completed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "benchmark.started": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "benchmark.completed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "profile.completed": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "experiment.accepted": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "experiment.rejected": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "best_version.updated": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "best_version.rolled_back": {
    run_id: identifier;
    iteration_id: identifier;
    experiment_id: identifier;
  };
  "device.updated": {
    run_id?: never;
    iteration_id?: never;
    experiment_id?: never;
  };
  "metric.updated": {
    run_id?: never;
    iteration_id?: never;
    experiment_id?: never;
  };
  "agent.heartbeat": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
  "artifact.registered": {
    run_id: identifier;
    iteration_id?: identifier;
    experiment_id?: identifier;
  };
};
export type TelemetryEvent<T extends EventType = EventType> = {
  [K in T]: EventBase &
    EventContexts[K] & { event_type: K; payload: EventPayloads[K] };
}[T];
