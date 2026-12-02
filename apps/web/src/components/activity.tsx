import schema from "../../../../packages/contracts/telemetry-v1.schema.json" with { type: "json" };
import type { JournalEntry, TelemetryEvent } from "../lib/types";
import { Badge, clock } from "./ui";

export const phases = schema.definitions.phase.enum;
export function displayPhase(phase: string) {
  return phase.charAt(0).toUpperCase() + phase.slice(1).toLowerCase();
}
export function Pipeline({ phase }: { phase: string }) {
  const position = phases.indexOf(phase);
  return (
    <ol className="pipeline" aria-label="Agent pipeline">
      {phases.slice(1).map((step, index) => (
        <li
          className={
            index + 1 === position
              ? "active"
              : index + 1 < position
                ? "done"
                : ""
          }
          aria-current={index + 1 === position ? "step" : undefined}
          key={step}
        >
          <span>{String(index + 1).padStart(2, "0")}</span>
          {displayPhase(step)}
        </li>
      ))}
    </ol>
  );
}
function summary(event: TelemetryEvent) {
  switch (event.event_type) {
    case "agent.phase.changed":
      return displayPhase(event.payload.phase);
    case "tool.started":
    case "tool.completed":
      return event.payload.tool + " · " + event.payload.summary;
    case "tool.failed":
      return event.payload.tool + " · " + event.payload.reason;
    case "experiment.started":
      return event.payload.strategy;
    case "experiment.accepted":
    case "experiment.rejected":
    case "best_version.updated":
    case "best_version.rolled_back":
    case "run.stopped":
    case "run.failed":
      return event.payload.reason;
    case "agent.task.updated":
      return event.payload.task;
    case "build.completed":
    case "correctness.completed":
    case "profile.completed":
      return event.payload.summary;
    case "benchmark.completed":
      return event.payload.results.length + " configured workloads";
    case "iteration.started":
      return "Iteration " + event.payload.number;
    case "artifact.registered":
      return event.payload.name;
    default:
      return null;
  }
}
export function ActivityTimeline({
  entries,
  max,
}: {
  entries: JournalEntry[];
  max?: number;
}) {
  const visible = entries
    .filter(({ event }) => event.event_type !== "agent.heartbeat")
    .slice(0, max);
  if (!visible.length)
    return <p className="muted tiny">No recorded activity yet.</p>;
  return (
    <ol className="activity-list">
      {visible.map(({ event, cursor }) => {
        const description = summary(event);
        return (
          <li key={cursor}>
            <span
              className={`event-dot event-${event.level}`}
              aria-hidden="true"
            />
            <div className="event-message">
              <strong>{event.event_type}</strong>
              {description && <p>{description}</p>}
            </div>
            <time dateTime={event.timestamp} className="mono muted">
              {clock(event.timestamp)}
            </time>
            {(event.level === "warn" || event.level === "error") && (
              <Badge tone={event.level === "warn" ? "amber" : "red"}>
                {event.level}
              </Badge>
            )}
          </li>
        );
      })}
    </ol>
  );
}
