import type { Repository } from "../../../api/src/db/repository";
export type * from "../../../api/src/domain/model";
export type { StudioConfig } from "../../../../packages/shared/src/config";
export type {
  EventType,
  TelemetryEvent,
} from "../../../../packages/contracts/src/generated";
export type Page<T> = { items: T[]; next_offset: number | null };
type RawEvolution = NonNullable<
  Awaited<ReturnType<Repository["getEvolution"]>>
>;
export type Evolution = Omit<RawEvolution, "experiments"> & {
  experiments: Page<RawEvolution["experiments"][number]>;
};
export type Overview = Awaited<ReturnType<Repository["getOverview"]>> & {
  mode: "fake" | "ascend";
};
export type Health = {
  status: "ok" | "degraded";
  database: "ready";
  supervisor: "ready" | "unavailable";
  mode: "fake" | "ascend";
  timestamp: string;
};
