import type { EventType, TelemetryEvent } from "../../lib/types";

// Device and metric events are not associated with a run.
export const runEventTypes = [
  "run.started",
  "run.paused",
  "run.resumed",
  "run.completed",
  "run.failed",
  "run.stopped",
  "iteration.started",
  "iteration.completed",
  "agent.phase.changed",
  "agent.hypothesis.created",
  "agent.plan.created",
  "agent.task.updated",
  "agent.usage.updated",
  "agent.heartbeat",
  "tool.started",
  "tool.completed",
  "tool.failed",
  "experiment.started",
  "code.changed",
  "build.started",
  "build.completed",
  "correctness.completed",
  "benchmark.started",
  "benchmark.completed",
  "profile.completed",
  "experiment.accepted",
  "experiment.rejected",
  "best_version.updated",
  "best_version.rolled_back",
  "artifact.registered",
] as const satisfies readonly EventType[];

type Detail = readonly [label: string, value: string | number];

export function eventDetails(event: TelemetryEvent): Detail[] {
  // Show explicitly chosen operator fields, never the raw payload, reasoning, or source snapshots.
  switch (event.event_type) {
    case "run.started":
      return [
        ["Mode", event.payload.mode === "fake" ? "Fake · simulated" : "Ascend"],
      ];
    case "run.failed":
    case "run.stopped":
    case "experiment.accepted":
    case "experiment.rejected":
    case "best_version.updated":
    case "best_version.rolled_back":
      return [["Reason", event.payload.reason]];
    case "iteration.started":
      return [["Iteration", event.payload.number]];
    case "agent.phase.changed":
      return [["Phase", event.payload.phase]];
    case "agent.plan.created":
      return [["Step count", event.payload.steps.length]];
    case "agent.task.updated":
      return [["Role", event.payload.role]];
    case "agent.usage.updated":
      return [
        ["Tokens", event.payload.tokens],
        ["Model calls", event.payload.llm_calls],
        ["Retries", event.payload.retries],
      ];
    case "tool.started":
    case "tool.completed":
      return [
        ["Tool", event.payload.tool],
        ["Summary", event.payload.summary],
      ];
    case "tool.failed":
      return [
        ["Tool", event.payload.tool],
        ["Reason", event.payload.reason],
      ];
    case "experiment.started":
      return [["Strategy", event.payload.strategy]];
    case "code.changed":
      return [["Language", event.payload.language]];
    case "build.completed":
      return [
        ["Result", event.payload.passed ? "Passed" : "Failed"],
        ["Summary", event.payload.summary],
      ];
    case "correctness.completed":
      return [
        ["Result", event.payload.passed ? "Passed" : "Failed"],
        ["Max absolute error", event.payload.max_abs_error],
        ["Max relative error", event.payload.max_rel_error],
        ["Summary", event.payload.summary],
      ];
    case "benchmark.completed":
      return [
        [
          "Source",
          event.payload.source === "fake" ? "Fake · simulated" : "Ascend",
        ],
        ["Measurements", event.payload.results.length],
      ];
    case "profile.completed":
      return [
        ["Artifact ID", event.payload.artifact_id],
        ["Summary", event.payload.summary],
      ];
    case "artifact.registered":
      return [
        ["File", event.payload.name],
        ["Kind", event.payload.kind],
        ["Bytes", event.payload.size],
      ];
    default:
      return [];
  }
}
