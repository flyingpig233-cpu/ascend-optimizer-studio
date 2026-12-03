import { randomUUID } from "node:crypto";
import type {
  StudioConfig,
  Settings,
} from "../../../../packages/shared/src/config";
import { isDeviceForRun } from "../../../../packages/shared/src/config";
import type {
  SupervisorClient,
  SupervisorResponse,
} from "../../../../packages/shared/src/ipc";
import { cdistGradAutoOperator } from "../../../../packages/shared/src/workloads";
import type { Repository } from "../db/repository";
import { DomainError } from "./errors";
import type { RunRow } from "./model";

export class Lifecycle {
  private readonly inFlight = new Map<string, Promise<SupervisorResponse>>();

  constructor(
    private repo: Repository,
    private supervisor: SupervisorClient,
    private settings: Settings,
    private notify: () => void,
  ) {}
  async start(config: StudioConfig) {
    if (!isDeviceForRun(config, this.settings.mode))
      throw new DomainError(400, "Device ID does not match the Studio mode");
    if (
      config.operator === cdistGradAutoOperator &&
      !this.settings.cdistGradAutoDevices.includes(config.device_id)
    )
      throw new DomainError(409, "Select a Studio-reserved CdistGrad device");
    const run = this.repo.createRun(randomUUID(), config, this.settings.mode);
    const outcome = await this.dispatch(run);
    if (!outcome.ok && outcome.statusCode < 500)
      throw new DomainError(outcome.statusCode, outcome.message);
    return this.repo.getRun(run.id) ?? run;
  }

  async reconcile() {
    for (const run of this.repo.queuedRuns(32)) {
      const outcome = await this.dispatch(run);
      if (!outcome.ok && outcome.statusCode >= 500) break;
    }
  }

  private dispatch(run: RunRow): Promise<SupervisorResponse> {
    const pending = this.inFlight.get(run.id);
    if (pending) return pending;
    const task = this.supervisor({
      action: "start",
      run_id: run.id,
      config: run.config,
      mode: run.mode,
    })
      .then((outcome) => {
        // An unavailable socket or a lost reply cannot establish that nothing started.
        if (
          !outcome.ok &&
          outcome.statusCode < 500 &&
          this.repo.getRun(run.id)?.status === "QUEUED"
        ) {
          this.repo.ingest({
            schema_version: 1,
            event_id: randomUUID(),
            sequence: 1,
            timestamp: new Date().toISOString(),
            run_id: run.id,
            event_type: "run.failed",
            level: "error",
            payload: { reason: outcome.message },
          });
          this.notify();
        }
        return outcome;
      })
      .finally(() => this.inFlight.delete(run.id));
    this.inFlight.set(run.id, task);
    return task;
  }
  async control(id: string, action: "pause" | "resume" | "stop") {
    const run = this.repo.getRun(id);
    if (!run) throw new DomainError(404, "Run not found");
    if (
      (action === "pause" && run.status !== "RUNNING") ||
      (action === "resume" && run.status !== "PAUSED") ||
      (action === "stop" &&
        !["QUEUED", "RUNNING", "PAUSED"].includes(run.status))
    )
      throw new DomainError(409, `Cannot ${action} a ${run.status} run`);
    if (run.status === "QUEUED") {
      const started = await this.dispatch(run);
      if (!started.ok)
        throw new DomainError(started.statusCode, started.message);
    }
    const outcome = await this.supervisor({ action, run_id: id });
    if (!outcome.ok) throw new DomainError(outcome.statusCode, outcome.message);
    return { run_id: id, status: outcome.status };
  }
}
