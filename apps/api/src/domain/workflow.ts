import type {
  TelemetryEvent,
  benchmark,
  mode,
} from "../../../../packages/contracts/src/generated";
import type { StudioConfig } from "../../../../packages/shared/src/config";
import { DomainError } from "./errors";
import type { RunStatus } from "./model";

type RunEventType = Extract<TelemetryEvent["event_type"], `run.${string}`>;
const transitions: Record<
  RunEventType,
  { from: readonly RunStatus[]; to: RunStatus }
> = {
  "run.started": { from: ["QUEUED"], to: "RUNNING" },
  "run.paused": { from: ["RUNNING"], to: "PAUSED" },
  "run.resumed": { from: ["PAUSED"], to: "RUNNING" },
  "run.completed": { from: ["RUNNING"], to: "COMPLETED" },
  "run.failed": { from: ["QUEUED", "RUNNING", "PAUSED"], to: "FAILED" },
  "run.stopped": { from: ["QUEUED", "RUNNING", "PAUSED"], to: "STOPPED" },
};

export function requireState(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new DomainError(409, message);
}

export function transitionRun(
  status: RunStatus,
  eventType: RunEventType,
): RunStatus {
  const transition = transitions[eventType];
  requireState(
    transition.from.includes(status),
    `${eventType} is not allowed while the run is ${status}`,
  );
  return transition.to;
}

// Fixed-width UTC keys preserve order for UTC timestamps with up to six fractional digits.
export function timestampKey(timestamp: string): string {
  const dot = timestamp.indexOf(".");
  return dot === -1
    ? `${timestamp.slice(0, -1)}.000000Z`
    : `${timestamp.slice(0, dot + 1)}${timestamp.slice(dot + 1, -1).padEnd(6, "0")}Z`;
}

export function checkedMeasurement(
  config: StudioConfig["benchmark"],
  runMode: mode,
  source: mode,
  results: benchmark[],
) {
  requireState(source === runMode, "Benchmark source must match the run mode");
  requireState(
    results.length === config.shapes.length,
    "Benchmarks must cover all configured shapes and dtype",
  );
  const remaining = new Map<string, number>();
  for (const shape of config.shapes) {
    const key = JSON.stringify(shape);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const environment = results[0];
  requireState(environment, "Benchmarks must contain at least one result");
  const { device_model, cann_version } = environment;
  requireState(
    source !== "ascend" || (device_model.trim() && cann_version?.trim()),
    "Ascend benchmarks require a device model and CANN version",
  );
  const latencies: number[] = [];
  for (const result of results) {
    const key = JSON.stringify(result.shape);
    const count = remaining.get(key) ?? 0;
    requireState(
      count > 0 && result.dtype === config.dtype,
      "Benchmark shape or dtype does not match the run configuration",
    );
    requireState(
      result.warmup_count === config.warmup_count &&
        result.repeat_count === config.repeat_count,
      "Benchmark warmup and repeat counts must match the run configuration",
    );
    remaining.set(key, count - 1);
    requireState(
      device_model === result.device_model &&
        cann_version === result.cann_version,
      "All benchmark shapes must use the same device model and CANN version",
    );
    latencies.push(result.latency_us);
  }
  // Sorting makes an identical set of measurements order-independent; a running mean avoids overflow.
  let latency_us = 0;
  latencies.sort((a, b) => a - b);
  for (const [index, latency] of latencies.entries())
    latency_us += (latency - latency_us) / (index + 1);
  return { latency_us, device_model, cann_version };
}

export function speedupFor(baseline: number, latency: number): number {
  const speedup = baseline / latency;
  requireState(
    Number.isFinite(speedup) && speedup > 0,
    "Benchmark latencies cannot be represented as a speedup",
  );
  return speedup;
}
